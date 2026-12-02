import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const chromeBinary = process.env.CHROME_BIN || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : 'google-chrome');
const editor = pathToFileURL(resolve(process.env.ATLAS_HTML || 'outputs/SQL_Atlas.html'));
const viewSql = `
create table dbo.orders (amount decimal(12, 2) not null);
go
create view dbo.order_totals as
    select sum(amount) as gross_amount
    from dbo.orders;
`;
const insertSql = `
create table dbo.orders (
    amount decimal(12, 2) not null,
    order_number int,
    adjustment decimal(12, 2)
);
create table dbo.order_totals (order_count int, gross_amount decimal(12, 2));

insert into dbo.order_totals (gross_amount)
select sum(amount) from dbo.orders;

insert into dbo.order_totals (gross_amount, order_count)
select sum(adjustment) as order_count, max(order_number) as gross_amount
from dbo.orders;
`;

function connect(chrome) {
  let sequence = 0;
  let buffer = '';
  const pending = new Map();
  const input = chrome.stdio[3];
  const output = chrome.stdio[4].setEncoding('utf8');

  function disconnect(error) {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  chrome.on('error', disconnect);
  input.on('error', disconnect);
  chrome.on('exit', (code, signal) => {
    disconnect(new Error(`Chrome exited (${signal || code}).`));
  });
  output.on('data', chunk => {
    buffer += chunk;
    let boundary;
    while ((boundary = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 1);
      const request = pending.get(message.id);
      if (!request) continue;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    }
  });

  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
}

async function openEditor(send, downloads) {
  const { browserContextId } = await send('Target.createBrowserContext');
  await send('Browser.setDownloadBehavior', {
    behavior: 'allow', downloadPath: downloads, browserContextId,
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Network.enable');
  await page('Network.emulateNetworkConditions', {
    offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
  });
  const { errorText } = await page('Page.navigate', { url: editor.href });
  assert.equal(errorText, undefined);

  async function evaluate(expression) {
    const { result, exceptionDetails } = await page('Runtime.evaluate', {
      expression, returnByValue: true,
    });
    assert.ok(!exceptionDetails, exceptionDetails?.exception?.description);
    return result.value;
  }

  await waitFor(
    () => evaluate(`(() => {
      const status = document.querySelector('#save-status')?.textContent;
      return ['Saved in browser', 'Download the project to save it'].includes(status)
        && document.querySelector('#object-count').textContent === '0';
    })()`),
    'a fresh empty editor',
  );
  assert.deepEqual(await evaluate('[location.protocol, navigator.onLine]'), ['file:', false]);
  return { page, evaluate, browserContextId };
}

async function waitFor(check, description) {
  const deadline = Date.now() + 65_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  assert.fail(`Timed out waiting for ${description}.`);
}

async function assertRenderedLineage(evaluate) {
  await waitFor(
    () => evaluate(`(() => {
      const error = document.querySelector('#import-error:not([hidden]), #toast.error:not([hidden])');
      if (error) throw new Error(error.textContent);
      const sources = document.querySelectorAll('#lineage-details .detail-select');
      return document.querySelector('#field-select').value === 'gross_amount'
        && Array.from(sources).some(source => source.textContent === 'orders.[amount]')
        && !!document.querySelector('#graph .edge.active');
    })()`),
    'the rendered orders.amount → order_totals.gross_amount edge',
  );
}

async function submitSql(evaluate, sql, database) {
  await evaluate(`(() => {
    if (!document.querySelector('#import-dialog').open) {
      document.querySelector('#import-button').click();
    }
    const database = ${JSON.stringify(database ?? null)};
    if (database !== null) document.querySelector('#import-database').value = database;
    document.querySelector('#import-text').value = ${JSON.stringify(sql)};
    document.querySelector('#run-import').click();
  })()`);
}

async function setFiles(page, selector, files) {
  const { root } = await page('DOM.getDocument');
  const { nodeId } = await page('DOM.querySelector', { nodeId: root.nodeId, selector });
  await page('DOM.setFileInputFiles', { nodeId, files });
}

async function chooseOption(evaluate, id, value) {
  await evaluate(`(() => {
    const select = document.getElementById(${JSON.stringify(id)});
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

const click = (evaluate, id) => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);

async function assertCardsApart(evaluate) {
  const overlaps = await evaluate(`(() => {
    const cards = Array.from(document.querySelectorAll('#graph-nodes .graph-node'),
      node => ({ name: node.dataset.object, box: node.querySelector('.node-box').getBoundingClientRect() }));
    const pairs = [];
    cards.forEach(({ name, box }, index) => {
      for (const other of cards.slice(index + 1)) {
        if (box.left < other.box.right && box.right > other.box.left
            && box.top < other.box.bottom && box.bottom > other.box.top)
          pairs.push([name, other.name]);
      }
    });
    return pairs;
  })()`);
  assert.deepEqual(overlaps, [], 'all cards have their own space');
}

test('removal previews downstream definitions and individual INSERTs before committing', () =>
  withChrome(async (send, directory) => {
    const { evaluate } = await openEditor(send, directory);
    await submitSql(evaluate, `
create table dbo.Stock (Qty int, Flag int);
create table Archive.dbo.Stock (Qty int);
create table dbo.Summary (Total int, Other int);
create view dbo.VisibleStock as
    select Qty as Available from dbo.Stock where Flag = 1;
create view dbo.DisplayStock as select Available as DisplayQty from dbo.VisibleStock;
insert into dbo.Stock (Qty) select 4;
insert into dbo.Summary (Total) select DisplayQty from dbo.DisplayStock;
insert into dbo.Summary (Other) select Qty from Archive.dbo.Stock;
create view dbo.Independent as select Other from dbo.Summary;
create table dbo.Receipt (CopyQty int);
insert into dbo.Receipt (CopyQty) select Other from dbo.Summary;
create table dbo.Tags (Label varchar(16));
create view dbo.TagStock as
    select Qty, Label, 7 as Marker from dbo.Stock cross join dbo.Tags;
`, 'Demo');
    const result = await importResult(evaluate);
    assert.ok(result.message, result.error);
    await click(evaluate, 'all-objects-tab');
    await evaluate(`document.querySelector('.object-item[data-object="demo.dbo.stock"]').click()`);
    const savedSQL = "SQLAtlasLocal.project.definitions.map(o => o.sql)";
    const before = await evaluate(savedSQL);
    const mappings = await evaluate('SQLAtlasLocal.project.inserts.map(i => i.sql)');
    async function preview() {
      await click(evaluate, 'remove-object');
      await waitFor(() => evaluate(`document.getElementById('remove-dialog').open &&
        !document.getElementById('confirm-removal').disabled`), 'the removal preview');
      return evaluate("document.getElementById('removal-impact').innerText");
    }
    const impact = await preview();
    for (const label of ['Demo.dbo.Stock', 'Qty', 'Flag', 'Demo.dbo.VisibleStock',
      'Available', 'Demo.dbo.DisplayStock', 'DisplayQty', 'Demo.dbo.Summary', 'Total',
      'Demo.dbo.TagStock', 'Label', 'Marker']) {
      assert.ok(impact.includes(label), label);
    }
    assert.ok(!impact.includes('Archive.dbo.Stock'));
    assert.ok(!impact.includes('Other'));
    assert.ok(!impact.includes('Independent'));
    assert.ok(!impact.includes('Receipt'));
    const listed = await evaluate(`Array.from(document.querySelectorAll('#removal-impact pre'), n => n.textContent)`);
    assert.deepEqual(listed, mappings.slice(0, 2));
    await click(evaluate, 'cancel-removal');
    await waitFor(() => evaluate("!document.getElementById('removal-impact').textContent"), 'discarding the preview');
    assert.deepEqual(await evaluate(savedSQL), before);
    assert.deepEqual(await evaluate('SQLAtlasLocal.project.inserts.map(i => i.sql)'), mappings);
    await preview();
    await click(evaluate, 'confirm-removal');
    await waitFor(() => evaluate("!document.getElementById('remove-dialog').open"), 'confirmed removal');
    assert.deepEqual(await evaluate(savedSQL), before.slice(1));
    assert.deepEqual(await evaluate('SQLAtlasLocal.project.inserts.map(i => i.sql)'), mappings.slice(1));
    assert.equal(await evaluate("document.getElementById('all-objects-tab').getAttribute('aria-pressed')"), 'true');
    assert.equal(await evaluate("SQLAtlasLocal.project.snapshot.objects.find(o => o.id === 'demo.dbo.stock').kind"), 'missing');
    assert.equal(await evaluate("SQLAtlasLocal.project.snapshot.objects.find(o => o.id === 'demo.dbo.tagstock').column_count"), 0);
    await click(evaluate, 'export-menu-button');
    await click(evaluate, 'export-html');
    const portable = await savedHtml(join(directory, 'SQL_Atlas.html'));
    assert.ok(!portable.includes(mappings[0]), 'portable HTML excludes the removed INSERT');
    await click(evaluate, 'save-project');
    const filename = join(directory, 'SQL_Atlas.lineage.json');
    const saved = await savedProject(filename);
    assert.equal(saved.format_version, 1);
    const reopened = await openEditor(send, directory);
    await setFiles(reopened.page, '#project-file', [filename]);
    await waitFor(() => reopened.evaluate("document.getElementById('toast').textContent === 'Project opened'"), 'the saved removal');
    assert.deepEqual(await reopened.evaluate(savedSQL), before.slice(1));
    await reopened.evaluate('document.querySelector(\'.object-item[data-object="demo.dbo.displaystock"]\').click()');
    await click(reopened.evaluate, 'remove-object');
    await waitFor(() => reopened.evaluate("!document.getElementById('confirm-removal').disabled"), 'the view removal preview');
    await click(reopened.evaluate, 'confirm-removal');
    await waitFor(() => reopened.evaluate("!document.getElementById('remove-dialog').open"), 'removing a view');
    assert.ok(!(await reopened.evaluate(savedSQL)).includes(before[4]));
    assert.deepEqual(await reopened.evaluate('SQLAtlasLocal.project.inserts.map(i => i.sql)'), mappings.slice(1));
  }));

async function pressEditorKey(page, key, modifiers = 0) {
  const keyCodes = { Tab: 9, Enter: 13, Escape: 27 };
  const event = { key, code: key, modifiers, windowsVirtualKeyCode: keyCodes[key] };
  const text = key === 'Enter' && modifiers === 0 ? '\r' : '';
  await page('Input.dispatchKeyEvent', { ...event, type: text ? 'keyDown' : 'rawKeyDown', text });
  await page('Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
}

test('removing the focused last object returns the project to its empty graph', () =>
  withChrome(async (send, directory) => {
    const { evaluate } = await openEditor(send, directory);
    await submitSql(evaluate, 'create table dbo.OnlyStock (Qty int);', 'Demo');
    assert.ok((await importResult(evaluate)).message);
    await chooseOption(evaluate, 'field-select', 'Qty');
    await click(evaluate, 'remove-object');
    await waitFor(() => evaluate("!document.getElementById('confirm-removal').disabled"), 'the last object preview');
    await click(evaluate, 'confirm-removal');
    await waitFor(() => evaluate("!document.getElementById('remove-dialog').open"), 'the empty graph');
    assert.deepEqual(await evaluate(`[SQLAtlasLocal.project.definitions.length,
      SQLAtlasLocal.project.root, document.getElementById('field-select').value,
      document.getElementById('root-select').disabled, document.getElementById('object-actions').hidden,
      document.querySelectorAll('#graph-nodes .graph-node').length]`), [0, null, '', true, true, 0]);
    await click(evaluate, 'save-project');
    const saved = await savedProject(join(directory, 'SQL_Atlas.lineage.json'));
    assert.equal(saved.view.lastColumn, undefined);
    assert.equal(saved.view.root, null);
    assert.equal(saved.view.field, '');
    assert.ok(!JSON.stringify(saved.view.positions).includes('demo.dbo.onlystock'));
  }));

async function importResult(evaluate) {
  return waitFor(() => evaluate(`(() => {
    if (document.querySelector('#run-import').disabled) return null;
    if (!document.querySelector('#import-dialog').open) {
      return { message: document.querySelector('#toast').textContent };
    }
    const error = document.querySelector('#import-error:not([hidden])');
    return error && { error: error.textContent };
  })()`), 'the import result');
}

async function fillControl(evaluate, selector, value) {
  await evaluate(`(() => {
    const control = document.querySelector(${JSON.stringify(selector)});
    control.value = ${JSON.stringify(value)};
    control.dispatchEvent(new Event(control.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  })()`);
}

async function previewGuided(evaluate) {
  await click(evaluate, 'preview-guided');
  return waitFor(() => evaluate(`(() => {
    const error = document.querySelector('#guided-error:not([hidden])');
    if (error) return { error: error.textContent };
    if (!document.getElementById('apply-guided').disabled)
      return { sql: document.getElementById('guided-preview').textContent };
  })()`), 'the T-SQL preview');
}

async function applyGuided(evaluate) {
  await click(evaluate, 'apply-guided');
  await waitFor(() => evaluate(`(() => {
    const error = document.querySelector('#guided-error:not([hidden])');
    if (error) throw new Error(error.textContent);
    return !document.getElementById('guided-dialog').open;
  })()`), 'the applied definition');
}

test('guided tables and views preview edits, trace aliases and reopen offline', () =>
  withChrome(async (send, directory) => {
    const { evaluate } = await openEditor(send, directory);
    const col = name => `#guided-columns [data-column-input="${name}"]`;
    await click(evaluate, 'new-object');
    await fillControl(evaluate, '#guided-database', 'North');
    await fillControl(evaluate, '#guided-name', 'Stock');
    await fillControl(evaluate, col('name'), 'Qty');
    await fillControl(evaluate, col('type'), 'decimal(10, 2)');
    await click(evaluate, 'add-guided-column');
    await fillControl(evaluate, '#guided-columns .guided-row:last-child [data-column-input="name"]', 'Code');
    const table = await previewGuided(evaluate);
    assert.match(table.sql, /create table.*\[Stock\]/is);
    assert.equal(await evaluate('SQLAtlasLocal.project.definitions.length'), 0);
    await fillControl(evaluate, col('nullability'), 'not null');
    assert.equal(await evaluate("document.getElementById('apply-guided').disabled"), true);
    assert.match((await previewGuided(evaluate)).sql, /not null/i);
    await applyGuided(evaluate);
    await click(evaluate, 'edit-object');
    await waitFor(() => evaluate("document.querySelectorAll('#guided-columns .guided-row').length === 2"), 'the saved table form');
    await evaluate("document.querySelector('#guided-columns .guided-row:last-child [data-remove-column]').click()");
    assert.match((await previewGuided(evaluate)).sql, /\[Qty\]/);
    await applyGuided(evaluate);
    assert.deepEqual(await evaluate('SQLAtlasLocal.project.definitions[0].columns.map(c => c.name)'), ['Qty']);

    await click(evaluate, 'all-objects-tab');
    await click(evaluate, 'new-object');
    await chooseOption(evaluate, 'guided-kind', 'view');
    await fillControl(evaluate, '#guided-database', 'South');
    await fillControl(evaluate, '#guided-name', 'Shelf');
    await chooseOption(evaluate, 'guided-source', 'north.dbo.stock');
    await fillControl(evaluate, col('alias'), 'Available');
    const view = await previewGuided(evaluate);
    assert.match(view.sql, /\[Qty\].*\bas\s+\[Available\]/is);
    assert.match(view.sql, /\[North\]\.\[dbo\]\.\[Stock\]/i);
    await applyGuided(evaluate);
    assert.equal(await evaluate("document.getElementById('all-objects-tab').getAttribute('aria-pressed')"), 'true');
    await evaluate("document.querySelector('#column-list [data-column=Available]').click()");
    assert.equal(await evaluate("document.getElementById('field-select').value"), 'Available');
    assert.equal(await evaluate("document.querySelector('#lineage-details [data-jump]').dataset.jump"), 'north.dbo.stock');
    await click(evaluate, 'save-project');
    const filename = join(directory, 'SQL_Atlas.lineage.json');
    const saved = await savedProject(filename);
    assert.equal(saved.format_version, 1);
    const reopened = await openEditor(send, directory);
    await setFiles(reopened.page, '#project-file', [filename]);
    await waitFor(() => reopened.evaluate("document.getElementById('field-select').value === 'Available'"), 'the saved guided view and trace');
    assert.equal(await reopened.evaluate("document.querySelector('#lineage-details [data-jump]').dataset.jump"), 'north.dbo.stock');
  }));

test('guided editing preserves unrepresented SQL and refuses name collisions', () =>
  withChrome(async (send, directory) => {
    const { evaluate } = await openEditor(send, directory);
    const filter = 'from dbo.Stock as s\n    where s.Flag = 1 /* active stock */';
    await submitSql(evaluate, `
create table dbo.Stock (Qty int default 10, Flag int, Top10Qty int, Distinct#Qty int);
create view dbo.Filtered as select s.Qty as OldQty ${filter};
create view dbo.Complex as
    with counted as (select Flag, count(*) as Total from dbo.Stock group by Flag)
    select Flag, Total from counted;
create view dbo.Featured as select Top10Qty from dbo.Stock;
create view dbo.Listed as select Distinct#Qty from dbo.Stock;
`, 'Demo');
    const result = await importResult(evaluate);
    assert.ok(result.message, result.error);
    async function editObject(name) {
      await evaluate(`document.querySelector('.object-item[data-object="demo.dbo.${name}"]').click()`);
      await click(evaluate, 'edit-object');
      await waitFor(() => evaluate(`document.getElementById('guided-dialog').open &&
        (!document.getElementById('guided-fields').hidden || !document.getElementById('guided-fallback').hidden)`), 'the guided edit options');
    }
    await editObject('filtered');
    await fillControl(evaluate, '#guided-columns [data-column-input="alias"]', 'Available');
    const draft = await previewGuided(evaluate);
    assert.ok(draft.sql?.includes(filter), draft.error || draft.sql);
    await applyGuided(evaluate);
    assert.ok(await evaluate(`SQLAtlasLocal.project.definitions.find(o => o.id === 'demo.dbo.filtered').sql.includes(${JSON.stringify(filter)})`));
    await editObject('featured');
    await fillControl(evaluate, '#guided-columns [data-column-input="alias"]', 'FeaturedQty');
    assert.match((await previewGuided(evaluate)).sql, /select\s+\[Top10Qty\] as \[FeaturedQty\]/i);
    await applyGuided(evaluate);
    await editObject('listed');
    await fillControl(evaluate, '#guided-columns [data-column-input="alias"]', 'ListedQty');
    assert.match((await previewGuided(evaluate)).sql, /select\s+\[Distinct#Qty\] as \[ListedQty\]/i);
    await applyGuided(evaluate);
    for (const name of ['stock', 'complex']) {
      await editObject(name);
      assert.equal(await evaluate("document.getElementById('guided-fallback').hidden"), false);
      const original = await evaluate(`SQLAtlasLocal.project.definitions.find(o => o.id === 'demo.dbo.${name}').sql`);
      await click(evaluate, 'guided-open-sql');
      assert.equal(await evaluate("document.getElementById('sql-editor').value"), original);
      assert.equal(await evaluate("document.getElementById('panel-sql').hidden"), false);
    }
    const before = await evaluate('SQLAtlasLocal.project.definitions.map(o => o.sql)');
    await click(evaluate, 'new-object');
    await fillControl(evaluate, '#guided-database', 'Demo');
    await fillControl(evaluate, '#guided-name', 'Stock');
    await fillControl(evaluate, '#guided-columns [data-column-input="name"]', 'Id');
    assert.match((await previewGuided(evaluate)).error, /already|exists|in use/i);
    await fillControl(evaluate, '#guided-name', '#Stock');
    assert.match((await previewGuided(evaluate)).error, /resolv|temporary|different name/i);
    assert.equal(await evaluate("document.getElementById('apply-guided').disabled"), true);
    assert.deepEqual(await evaluate('SQLAtlasLocal.project.definitions.map(o => o.sql)'), before);
  }));

async function savedProject(filename) {
  return waitFor(async () => {
    try {
      return JSON.parse(await readFile(filename, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }, 'the saved project download');
}

async function savedHtml(filename) {
  return waitFor(async () => {
    try {
      const html = await readFile(filename, 'utf8');
      if (html.trimEnd().endsWith('</html>')) return html;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }, 'the portable editor download');
}

for (const [kind, sql] of [['view', viewSql], ['insert', insertSql]]) {
  test(`${kind} lineage survives saving and reopening`, () => verifyRoundTrip(kind, sql));
}

async function withChrome(run) {
  const directory = await mkdtemp(join(tmpdir(), 'sql-atlas-test-'));
  const chrome = spawn(chromeBinary, [
    '--headless',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--remote-debugging-pipe',
    `--user-data-dir=${join(directory, 'profile')}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => chrome.once('close', resolve));
  const watchdog = setTimeout(() => chrome.kill('SIGKILL'), 150_000);
  const send = connect(chrome);
  try {
    await run(send, directory);
  } finally {
    chrome.kill();
    await closed;
    clearTimeout(watchdog);
    await rm(directory, { recursive: true, force: true });
  }
}

async function verifyRoundTrip(kind, sql) {
  return withChrome(async (send, directory) => {
    const filename = join(directory, 'SQL_Atlas.lineage.json');
    const first = await openEditor(send, directory);
    await submitSql(first.evaluate, sql, 'atlas_test');
    await waitFor(
      () => first.evaluate(`(() => {
        const error = document.querySelector('#import-error:not([hidden])');
        if (error) throw new Error(error.textContent);
        return !document.querySelector('#import-dialog').open
          && document.querySelector('#object-count').textContent === '2';
      })()`),
      'the synthetic SQL to import',
    );
    await first.evaluate(`(() => {
      const root = document.querySelector('#root-select');
      root.value = 'atlas_test.dbo.order_totals';
      root.dispatchEvent(new Event('change', { bubbles: true }));
      const field = document.querySelector('#field-select');
      field.value = 'gross_amount';
      field.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await assertRenderedLineage(first.evaluate);
    await first.evaluate("document.querySelector('#save-project').click()");
    const project = await savedProject(filename);

    const target = project.snapshot.objects.find(obj => obj.id === 'atlas_test.dbo.order_totals');
    assert.equal(target.kind, kind === 'insert' ? 'table' : 'view');
    const valueMappings = project.snapshot.column_edges
      .filter(edge => edge.target === target.id && edge.role === 'value')
      .map(edge => `${edge.source}.${edge.source_column} → ${edge.target_column}`)
      .sort();
    const expectedMappings = ['atlas_test.dbo.orders.amount → gross_amount'];
    if (kind === 'insert') {
      expectedMappings.push(
        'atlas_test.dbo.orders.adjustment → gross_amount',
        'atlas_test.dbo.orders.order_number → order_count',
      );
      assert.deepEqual(target.columns.map(column => column.name), ['order_count', 'gross_amount']);
      assert.equal(project.inserts.length, 2);
    }
    assert.deepEqual(valueMappings, expectedMappings.sort());
    await send('Target.disposeBrowserContext', { browserContextId: first.browserContextId });

    const reopened = await openEditor(send, directory);
    await reopened.evaluate(`(() => {
      document.querySelector('#export-menu-button').click();
      document.querySelector('#open-project').click();
    })()`);
    await setFiles(reopened.page, '#project-file', [filename]);
    await assertRenderedLineage(reopened.evaluate);
    if (kind === 'insert') {
      const rejected = [
        [`
          insert into dbo.order_totals (gross_amount, order_count)
          select amount from dbo.orders;
        `, /2 target columns.*1 SELECT expression/i],
        [`
          insert into dbo.order_totals (gross_amount)
          select o.* from dbo.orders o cross join dbo.missing;
        `, /1 target column.*3 SELECT expressions/i],
      ];
      for (const [invalidSql, expectedMessage] of rejected) {
        await submitSql(reopened.evaluate, invalidSql, 'atlas_test');
        const message = await waitFor(
          () => reopened.evaluate(`(() => {
            const error = document.querySelector('#import-error:not([hidden])');
            return error?.textContent || (!document.querySelector('#import-dialog').open && 'Import succeeded');
          })()`),
          'a column-count validation error',
        );
        assert.match(message, expectedMessage);
        assert.equal(await reopened.evaluate("document.querySelector('#object-count').textContent"), '2');
        assert.equal(await reopened.evaluate("document.querySelector('#field-select').value"), 'gross_amount');
        assert.ok(await reopened.evaluate("!!document.querySelector('#graph .edge.active')"));
      }
    }
  });
}

const productsInsert = "insert into Products (ProductName, Price) select 'Keyboard', 49.99";

test('bulk import shows both Products constants and reports skipped SQL', () =>
  withChrome(async (send, directory) => {
    const { page, evaluate } = await openEditor(send, directory);
    const schema = join(directory, 'schema.sql');
    const mappings = join(directory, 'mappings.sql');
    await writeFile(schema, Buffer.from(`\ufeffuse [Inventory]
go
set ansi_nulls on
go
create table [dbo].[Products] (
    [ProductName] [nvarchar](80) not null default ')',
    [Price] [decimal](10, 2) not null
) on [PRIMARY]
go
exec(N'create table dbo.Hidden (id int)')
go
grant select, update on dbo.Products to [TestReader] with grant option
go
deny delete on dbo.Products to [TestReader]
go
use [master]
`, 'utf16le'));
    await writeFile(mappings, productsInsert);
    await evaluate("document.querySelector('#import-button').click()");
    await evaluate("document.querySelector('#import-database').value = 'Inventory'");
    await setFiles(page, '#sql-files', [schema, mappings]);
    await waitFor(() => evaluate(
      "document.querySelector('#import-files-list').textContent.includes('mappings.sql')",
    ), 'both selected filenames');
    await evaluate("document.querySelector('#run-import').click()");
    const result = await importResult(evaluate);
    assert.ok(result.message, result.error);
    assert.equal(await evaluate("document.querySelector('#object-count').textContent"), '1');
    assert.equal(await evaluate("document.querySelector('#inspector-path').textContent"), 'Inventory.dbo.Products');
    for (const [column, literal] of [['ProductName', "'Keyboard'"], ['Price', '49.99']]) {
      const detail = await evaluate(`(() => {
        const field = document.querySelector('#field-select');
        field.value = ${JSON.stringify(column)};
        field.dispatchEvent(new Event('change'));
        const card = document.querySelector('#panel-lineage:not([hidden]) .detail-card');
        return [card.querySelector('h3').textContent, card.querySelector('.rule-tag').textContent,
          card.querySelector('pre').textContent, document.querySelectorAll('#graph .edge').length];
      })()`);
      assert.deepEqual(detail, [column, 'Constant', literal, 0]);
    }
    assert.match(result.message, /1 definition/i);
    assert.match(result.message, /1 INSERT/i);
    assert.match(result.message, /skip/i);
    assert.match(result.message, /\bEXEC\b/i);
    assert.match(result.message, /\bSET\b/i);
    assert.match(result.message, /\bGRANT\b/i);
    assert.match(result.message, /\bDENY\b/i);
  }));

test('missing INSERT targets explain the actual database and schema and accept a corrected definition', () =>
  withChrome(async (send, directory) => {
    const { evaluate } = await openEditor(send, directory);
    const cases = [
      [undefined, '', 'abc', 'FINANCE.dbo.abc', /Default database/i, /default schema/i],
      ['  ', '', 'abc', 'FINANCE.dbo.abc', /blank Default database/i, /default schema/i],
      ['Warehouse', '', 'abc', 'Warehouse.dbo.abc', /Default database/i, /default schema/i],
      ['', 'use Inventory\ngo\n', 'sales.abc', 'Inventory.sales.abc', /USE \[?Inventory/i, /schema.*target/i],
      ['Warehouse', 'use Inventory\ngo\n', 'OtherDb.ops.abc', 'OtherDb.ops.abc', /database.*target/i, /schema.*target/i],
    ];
    for (const [database, setup, target, resolved, databaseSource, schemaSource] of cases) {
      const sql = setup + `insert into ${target} (Price) select 49.99`;
      await submitSql(evaluate, sql, database);
      const { error } = await importResult(evaluate);
      assert.ok(error?.includes(resolved), error);
      assert.match(error, databaseSource);
      assert.match(error, schemaSource);
      assert.match(error, /create table/i);
      assert.equal(await evaluate("document.querySelector('#import-text').value"), sql);
      assert.equal(await evaluate("document.querySelector('#object-count').textContent"), '0');
    }
    await submitSql(evaluate, `create table sales.abc (Price decimal(10, 2));
insert into sales.abc (Price) select 49.99;`, 'Warehouse');
    const result = await importResult(evaluate);
    assert.ok(result.message, result.error);
    assert.equal(await evaluate("document.querySelector('#inspector-path').textContent"), 'Warehouse.sales.abc');
  }));

test('ambiguous batches and unsupported writes are rejected without publishing a partial table', () =>
  withChrome(async (send, directory) => {
    const { evaluate } = await openEditor(send, directory);
    const rejects = [
      ['create table Products (id int)\nupdate Products set id = 42', /semicolon|separator/i],
      ['create table Products (id int, label nvarchar(10)', /closing|parenthesis/i],
      ['create table Products (id int); set ansi_nulls on\nupdate Products set id = 42', /semicolon|separator/i],
      ['select 1 as id into dbo.ProductCopy', /SELECT.*INTO/i],
      ['insert into Remote.Inventory.sales.abc (id) select 1', /four.part|linked server/i],
    ];
    await evaluate("document.querySelector('#import-name').value = 'dbo.NamedSelect'");
    for (const [sql, reason] of rejects) {
      await submitSql(evaluate, sql);
      const { error } = await importResult(evaluate);
      assert.ok(error, sql);
      assert.match(error, reason);
      assert.equal(await evaluate("document.querySelector('#object-count').textContent"), '0');
    }
  }));

test('a rejected bulk import preserves a saved graph, its qualified names and the import draft', () =>
  withChrome(async (send, directory) => {
    const { page, evaluate } = await openEditor(send, directory);
    const legacy = join(directory, 'existing.lineage.json');
    await writeFile(legacy, JSON.stringify({
      format_version: 1, id: 'synthetic-legacy', name: 'Existing project',
      definitions: [
        { name: 'FINANCE.dbo.Orders', database: 'FINANCE', sql: 'create table Orders (amount int)' },
        { name: 'FINANCE.reports.Totals', database: 'FINANCE',
          sql: 'create view reports.Totals as select amount as total from dbo.Orders' },
        { name: 'OldServer.Archive.LegacyItem', database: 'FINANCE',
          sql: 'create table OldServer.Archive.sales.LegacyItem (id int)' },
      ],
      root: 'finance.reports.totals', view: { root: 'finance.reports.totals', field: 'total' },
    }));
    await setFiles(page, '#project-file', [legacy]);
    await waitFor(() => evaluate("!!document.querySelector('#graph .edge.active')"), 'the saved lineage');
    const graph = () => evaluate(`(() => {
      const { definitions, snapshot, inserts = [] } = window.SQLAtlasLocal.project;
      return { definitions, snapshot, inserts, field: document.querySelector('#field-select').value,
        root: document.querySelector('#root-select').value,
        edge: !!document.querySelector('#graph .edge.active') };
    })()`);
    const previous = await graph();
    const savedNames = ['FINANCE.dbo.Orders', 'FINANCE.reports.Totals', 'OldServer.Archive.LegacyItem'];
    assert.deepEqual(previous.definitions.map(d => d.name), savedNames);
    const file = join(directory, 'replacement.sql');
    await writeFile(file, 'create table FINANCE.dbo.Orders (different int)');
    await evaluate("document.querySelector('#import-button').click()");
    await setFiles(page, '#sql-files', [file]);
    await waitFor(() => evaluate("document.querySelector('#import-files-list').textContent.includes('replacement.sql')"), 'the staged replacement');
    for (const [sql, reason] of [
      ['update dbo.Orders set amount = 1', /UPDATE/i],
      ['insert into dbo.Orders (amount) values (1)', /INSERT INTO … SELECT/i],
      ['set ansi_nulls on; execute dbo.AuditOnly;', /skipped 1 SET, 1 EXECUTE/i],
      ['select 1 as Example', /object name for a standalone SELECT/i],
      ['insert into abc (Price) select 49.99', /Warehouse\.dbo\.abc/],
    ]) {
      await submitSql(evaluate, sql, 'Warehouse');
      const { error } = await importResult(evaluate);
      assert.match(error, reason);
      assert.deepEqual(await graph(), previous);
      assert.equal(await evaluate("document.querySelector('#import-text').value"), sql);
      assert.match(await evaluate("document.querySelector('#import-files-list').textContent"), /replacement\.sql/);
    }
    await evaluate("document.querySelector('#clear-import-files').click()");
    await submitSql(evaluate, 'create table abc (Price decimal(10, 2));\ninsert into abc (Price) select 49.99');
    const result = await importResult(evaluate);
    assert.ok(result.message, result.error);
    await evaluate("document.querySelector('#save-project').click()");
    const saved = join(directory, 'SQL_Atlas.lineage.json');
    const project = await savedProject(saved);
    const names = [...savedNames, 'Warehouse.dbo.abc'];
    assert.deepEqual(project.definitions.map(d => d.name), names);
    const reopened = await openEditor(send, directory);
    await setFiles(reopened.page, '#project-file', [saved]);
    await waitFor(() => reopened.evaluate("!!document.querySelector('#graph .edge.active')"), 'the original edge after retry and reopen');
    assert.deepEqual(await reopened.evaluate(
      "Array.from(document.querySelector('#root-select').options, option => option.textContent).sort()",
    ), names.toSorted());
  }));

for (const [name, id] of [['Import SQL', 'import-text'], ['SQL tab', 'sql-editor']]) {
  test(`${name} edits indentation and releases keyboard focus`, () =>
    withChrome(async (send, directory) => {
      const { evaluate, page } = await openEditor(send, directory);
      await page('Emulation.setDeviceMetricsOverride', {
        width: 800, height: 600, deviceScaleFactor: 1, mobile: false,
      });
      const original = 'create view dbo.PriceList as\nselect 49.99 as Price';
      if (id === 'import-text') {
        await evaluate("document.querySelector('#import-button').click()");
      } else {
        await submitSql(evaluate, original);
        assert.ok((await importResult(evaluate)).message);
        await evaluate("document.querySelector('[data-panel=sql]').click()");
        assert.ok(await evaluate(`(() => {
          const hint = document.querySelector('#sql-editor-keys').getBoundingClientRect();
          return hint.height > 0 && hint.bottom <= document.querySelector('#panel-sql').getBoundingClientRect().bottom;
        })()`), 'the keyboard exit hint fits in the compact inspector');
      }
      const field = `document.getElementById(${JSON.stringify(id)})`;
      const focus = () => evaluate('document.activeElement.id');
      const key = (name, modifiers) => pressEditorKey(page, name, modifiers);
      const select = (value, start, end = start, direction = 'forward') => evaluate(`(() => {
        const field = ${field};
        field.focus();
        field.value = ${JSON.stringify(value)};
        field.setSelectionRange(${start}, ${end}, ${JSON.stringify(direction)});
      })()`);
      const state = () => evaluate(`(() => {
        const field = ${field};
        return [field.value, field.selectionStart, field.selectionEnd];
      })()`);

      await select('select Price', 7);
      await key('Tab');
      assert.deepEqual(await state(), ['select     Price', 11, 11]);
      assert.equal(await focus(), id);

      const block = 'select\n    Price,\n  Units\nfrom dbo.Products';
      const start = block.indexOf('Price') + 1, end = block.indexOf('from');
      await select(block, start, end, 'backward');
      await key('Tab');
      assert.deepEqual(await state(), [
        'select\n        Price,\n      Units\nfrom dbo.Products', start + 4, end + 8,
      ]);
      assert.equal(await evaluate(`${field}.selectionDirection`), 'backward');
      await key('Tab', 8);
      assert.deepEqual(await state(), [block, start, end]);
      assert.equal(await evaluate(`${field}.selectionDirection`), 'backward');

      await select('  select\n\tPrice\nfrom t', 1, 16);
      await key('Tab', 8);
      assert.deepEqual(await state(), ['select\nPrice\nfrom t', 0, 13]);
      await select('    Price', 2);
      await key('Tab', 8);
      assert.deepEqual(await state(), ['Price', 0, 0]);
      await select('    ', 4);
      await key('Tab', 8);
      assert.deepEqual(await state(), ['', 0, 0]);

      await select('    Price + Tax', 9, 12);
      await key('Enter');
      assert.deepEqual(await state(), ['    Price\n    Tax', 14, 14]);
      assert.ok(await evaluate("document.execCommand('undo')"));
      assert.equal((await state())[0], '    Price + Tax');

      await select(original, original.indexOf('select'));
      await key('Tab');
      const formatted = original.replace('\nselect', '\n    select');
      assert.equal((await state())[0], formatted);
      await key('Escape');
      assert.equal(await focus(), id);
      await page('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Shift', code: 'ShiftLeft',
        windowsVirtualKeyCode: 16, modifiers: 8 });
      await key('Tab', 8);
      await page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft',
        windowsVirtualKeyCode: 16 });
      assert.equal(await focus(), id === 'import-text' ? 'import-name' : 'apply-sql');
      await key('Tab');
      assert.equal(await focus(), id);
      if (id === 'import-text') {
        await key('Escape');
        await key('Tab');
        assert.equal(await evaluate('document.activeElement.value'), 'cancel');
        await key('Tab');
        assert.equal(await focus(), 'run-import');
        await key('Enter');
        const result = await importResult(evaluate);
        assert.ok(result.message, result.error);
      } else {
        assert.equal(await evaluate("document.querySelector('#sql-state').textContent"), 'Draft · unapplied');
        assert.equal(await evaluate("window.SQLAtlasLocal.project.definitions[0].sql"), original);
        await key('Escape');
        await key('Tab');
        assert.ok(await evaluate(`!document.hasFocus() || document.activeElement !== ${field}`));
        await evaluate(`${field}.focus()`);
        await key('Enter', process.platform === 'darwin' ? 4 : 2);
        await waitFor(() => evaluate(
          "document.querySelector('#sql-state').textContent === 'Saved definition'",
        ), 'the keyboard edit to apply');
      }
      assert.equal(await evaluate("window.SQLAtlasLocal.project.definitions[0].sql"), formatted);
      assert.equal(await evaluate("document.querySelector('#field-select').options[1].textContent"), 'Price');
    }));
}

test('incoming arrows stay separate at different zoom levels and the legend stays visible', () =>
  withChrome(async (send, directory) => {
    const { page, evaluate } = await openEditor(send, directory);
    const resize = (width, height) => page('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false,
    });
    await resize(1440, 900);
    await submitSql(evaluate, `
create table dbo.Prices (ProductId int, Amount int);
create table dbo.Fees (ProductId int, Amount int);
create table dbo.Discounts (ProductId int, Amount int, Enabled bit);
go
create view dbo.Quotes as
    select p.Amount + f.Amount - case when d.Enabled = 1 then d.Amount else 0 end as Total
    from dbo.Prices as p
    join dbo.Fees as f on f.ProductId = p.ProductId
    join dbo.Discounts as d on d.ProductId = p.ProductId;
`, 'Inventory');
    const result = await importResult(evaluate);
    assert.ok(result.message, result.error);
    await chooseOption(evaluate, 'root-select', 'inventory.dbo.quotes');
    await chooseOption(evaluate, 'field-select', 'Total');
    await click(evaluate, 'show-rows');
    assert.equal(await evaluate("document.getElementById('graph-stats').textContent"), '4 objects · 7 edges');

    for (const [actions, expectedZoom] of [
      [['zoom-reset', 'zoom-out', 'zoom-out'], 69], [['zoom-reset'], 100],
      [['zoom-in', 'zoom-in'], 144],
    ]) {
      for (const id of actions) await click(evaluate, id);
      const drawing = await evaluate(`(() => {
        const root = document.querySelector('.graph-node.final .node-box').getBoundingClientRect();
        const paths = document.querySelectorAll('#graph-edges path[marker-end]');
        const arrows = Array.from(paths, path => {
          const marker = document.querySelector(path.getAttribute('marker-end').slice(4, -1));
          const matrix = path.getScreenCTM();
          const end = path.getPointAtLength(path.getTotalLength()).matrixTransform(matrix);
          const strokeScale = marker.getAttribute('markerUnits') === 'userSpaceOnUse'
            ? 1 : parseFloat(getComputedStyle(path).strokeWidth);
          return { y: end.y, x: end.x, height: marker.markerHeight.baseVal.value * strokeScale * matrix.d,
            role: marker.id };
        }).sort((a, b) => a.y - b.y);
        return { arrows, left: root.left, top: root.top, bottom: root.bottom,
          zoom: parseInt(document.querySelector('#zoom-reset').textContent) };
      })()`);
      assert.equal(drawing.zoom, expectedZoom);
      assert.equal(drawing.arrows.length, 7, 'three values, one condition and three row filters');
      const scale = expectedZoom / 100;
      for (const [index, arrow] of drawing.arrows.entries()) {
        assert.ok(arrow.height <= 9 * scale, `oversized ${arrow.role} at ${expectedZoom}%`);
        assert.ok(Math.abs(arrow.x - drawing.left) <= 5 * scale);
        assert.ok(arrow.y > drawing.top && arrow.y < drawing.bottom);
        if (index) {
          const previous = drawing.arrows[index - 1];
          assert.ok(arrow.y - previous.y > (previous.height + arrow.height) / 2 + scale,
            `overlapping incoming arrows at ${expectedZoom}%`);
        }
      }
    }

    assert.ok(await evaluate(`document.querySelector('#graph-nodes .final .root-symbol') !== null
      && document.querySelector('.legend .root-symbol') !== null
      && document.querySelector('.legend [marker-end="url(#arrow-row)"]') !== null
      && document.querySelector('.legend').textContent.includes('Row filter')`));
    assert.notEqual(await evaluate("document.querySelector('#arrow-row path').getAttribute('d')"),
      await evaluate("document.querySelector('#arrow-value path').getAttribute('d')"));
    for (const [width, height, expand] of [
      [1440, 900, false], [800, 600, false], [390, 844, false], [800, 600, true],
    ]) {
      await resize(width, height);
      if (expand) await click(evaluate, 'fullscreen-graph');
      assert.ok(await evaluate(`(() => {
        const canvas = document.querySelector('#canvas').getBoundingClientRect();
        return Array.from(document.querySelectorAll('.legend > span')).every(item => {
          const b = item.getBoundingClientRect();
          const topElement = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
          return b.width && b.height && b.left >= 0 && b.right <= innerWidth && b.top >= 0
            && b.bottom <= innerHeight && (b.bottom <= canvas.top || b.top >= canvas.bottom)
            && item.contains(topElement);
        });
      })()`), `unobstructed legend at ${width} × ${height}`);
    }
  }));

test('All objects opens without a root and restores a multi-database project and its focused column', () =>
  withChrome(async (send, directory) => {
    const first = await openEditor(send, directory);
    const allPressed = "document.getElementById('all-objects-tab')?.getAttribute('aria-pressed')";
    assert.ok(await first.evaluate("!!document.getElementById('all-objects-tab')"), 'All objects is available in an empty project');
    await click(first.evaluate, 'all-objects-tab');
    assert.equal(await first.evaluate(allPressed), 'true');
    await submitSql(first.evaluate, `
use North
go
create table dbo.Products (ProductId int, Price int);
create table South.dbo.Products (ProductId int, Price int);
create table dbo.Unused (Code int);
go
create view dbo.PriceList as
    select ProductId, Price as ListedPrice from dbo.Products;
go
use South
go
create view dbo.PriceList as
    select ProductId, Price as ListedPrice from dbo.Products;
go
create view dbo.ComparePrices as
    select n.Price as NorthPrice, s.Price as SouthPrice
    from North.dbo.Products as n
    join dbo.Products as s on s.ProductId = n.ProductId;
`);
    const result = await importResult(first.evaluate);
    assert.ok(result.message, result.error);
    const names = ['North.dbo.PriceList', 'North.dbo.Products', 'North.dbo.Unused',
      'South.dbo.ComparePrices', 'South.dbo.PriceList', 'South.dbo.Products'];
    const pairs = [
      'north.dbo.products → north.dbo.pricelist', 'north.dbo.products → south.dbo.compareprices',
      'south.dbo.products → south.dbo.compareprices', 'south.dbo.products → south.dbo.pricelist',
    ];
    async function checkOverview(evaluate) {
      assert.equal(await evaluate(allPressed), 'true');
      assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#graph-nodes .graph-node'),
        node => node.getAttribute('aria-label')).sort()`), names);
      assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#graph-edges .hit'),
        edge => edge.dataset.source + ' → ' + edge.dataset.target).sort()`), pairs);
      assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#graph-nodes .graph-node'))
        .filter(node => node.querySelector('.node-name').textContent === 'Products')
        .map(node => node.querySelector('.node-count').textContent).sort()`), ['North.dbo', 'South.dbo']);
      assert.equal(await evaluate("document.querySelectorAll('#graph-nodes .final, #graph-nodes .inactive, #graph-nodes .fold-node').length"), 0);
    }
    await checkOverview(first.evaluate);
    await first.evaluate("document.querySelector('.object-item[data-object=\"south.dbo.compareprices\"]').click()");
    assert.equal(await first.evaluate("document.getElementById('inspector-path').textContent"), 'South.dbo.ComparePrices');
    await checkOverview(first.evaluate);
    await first.evaluate("document.querySelector('#column-list [data-column=SouthPrice]').click()");
    await click(first.evaluate, 'only-chain');
    async function checkColumn(evaluate) {
      assert.deepEqual(await evaluate(`[
        document.getElementById('root-select').value, document.getElementById('field-select').value,
        document.getElementById('only-chain').checked,
        ...Array.from(document.querySelectorAll('#graph-nodes .graph-node'), n => n.dataset.object).sort()
      ]`), ['south.dbo.compareprices', 'SouthPrice', true, 'south.dbo.compareprices', 'south.dbo.products']);
      assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#lineage-details .detail-select'),
        link => [link.dataset.jump, link.textContent])`), [['south.dbo.products', 'South.dbo.Products.[Price]']]);
    }
    await checkColumn(first.evaluate);
    await click(first.evaluate, 'all-objects-tab');
    await first.evaluate("document.querySelector('.object-item[data-object=\"north.dbo.products\"]').click()");
    await checkOverview(first.evaluate);
    await click(first.evaluate, 'zoom-reset');
    await click(first.evaluate, 'zoom-out');
    await click(first.evaluate, 'save-project');
    const filename = join(directory, 'SQL_Atlas.lineage.json');
    const saved = await savedProject(filename);
    assert.equal(saved.format_version, 1);
    assert.equal(saved.view.field, 'SouthPrice');
    await send('Target.disposeBrowserContext', { browserContextId: first.browserContextId });

    const reopened = await openEditor(send, directory);
    await setFiles(reopened.page, '#project-file', [filename]);
    await waitFor(() => reopened.evaluate(allPressed).then(value => value === 'true'), 'the saved All objects view');
    await checkOverview(reopened.evaluate);
    assert.equal(await reopened.evaluate("document.getElementById('zoom-reset').textContent"), '83%');
    await click(reopened.evaluate, 'field-tab');
    await checkColumn(reopened.evaluate);
    await click(reopened.evaluate, 'overview-tab');
    assert.equal(await reopened.evaluate("document.querySelectorAll('#graph-nodes .graph-node').length"), 3);
    assert.equal(await reopened.evaluate("document.querySelector('#graph-nodes .final').dataset.object"), 'south.dbo.compareprices');
    await reopened.evaluate("document.querySelector('#graph-nodes .final .fold-node').dispatchEvent(new MouseEvent('click', { bubbles: true }))");
    assert.equal(await reopened.evaluate("document.querySelectorAll('#graph-nodes .graph-node').length"), 1);
    await click(reopened.evaluate, 'all-objects-tab');
    await checkOverview(reopened.evaluate);
    await click(reopened.evaluate, 'field-tab');
    assert.equal(await reopened.evaluate("document.getElementById('field-select').value"), 'SouthPrice');
  }));

test('later imports place new disconnected objects clear of existing cards', () =>
  withChrome(async (send, directory) => {
    const { evaluate } = await openEditor(send, directory);
    await click(evaluate, 'all-objects-tab');
    await submitSql(evaluate, 'create table dbo.Stock (Id int);', 'Inventory');
    assert.ok((await importResult(evaluate)).message);
    const originalPosition = "document.querySelector('.graph-node[data-object=\"inventory.dbo.stock\"]').getAttribute('transform')";
    const before = await evaluate(originalPosition);
    await submitSql(evaluate, 'create table dbo.Prices (Id int);');
    assert.ok((await importResult(evaluate)).message);
    assert.equal(await evaluate(originalPosition), before);
    assert.equal(await evaluate("document.querySelectorAll('.graph-node').length"), 2);
    await assertCardsApart(evaluate);
  }));

test('making room for additional row arrows keeps adjacent cards readable', () =>
  withChrome(async (send, directory) => {
    const { evaluate } = await openEditor(send, directory);
    const numbers = [1, 2, 3, 4, 5, 6, 7];
    const tables = numbers.map(i => `create table dbo.Source${i} (Id int, Amount int);`).join('\n');
    const total = numbers.map(i => `s${i}.Amount`).join(' + ');
    const from = 'from dbo.Source1 as s1';
    const joins = numbers.slice(1).map(i => `join dbo.Source${i} as s${i} on s${i}.Id = s1.Id`).join('\n    ');
    const crosses = numbers.slice(1).map(i => `cross join dbo.Source${i} as s${i}`).join('\n    ');
    await submitSql(evaluate, `${tables}
go
create view dbo.AHub as
    select ${total} as Amount
    ${from}
    ${joins};
go
create view dbo.ZPeer as
    select ${total} as Amount
    ${from}
    ${crosses};
go
create view dbo.Final as
    select h.Amount + p.Amount as Total from dbo.AHub as h cross join dbo.ZPeer as p;
`, 'Inventory');
    const result = await importResult(evaluate);
    assert.ok(result.message, result.error);
    await chooseOption(evaluate, 'root-select', 'inventory.dbo.final');
    await chooseOption(evaluate, 'field-select', 'Total');
    await assertCardsApart(evaluate);
    await click(evaluate, 'show-rows');
    assert.equal(await evaluate("document.querySelectorAll('#graph-edges .row').length"), 7);
    await assertCardsApart(evaluate);
  }));

test('a portable editor restores its saved graph beside a newer starter-editor autosave', () =>
  withChrome(async (send, directory) => {
    const first = await openEditor(send, directory);
    await submitSql(first.evaluate, viewSql, 'Warehouse');
    const imported = await importResult(first.evaluate);
    assert.ok(imported.message, imported.error);
    await chooseOption(first.evaluate, 'root-select', 'warehouse.dbo.order_totals');
    await chooseOption(first.evaluate, 'field-select', 'gross_amount');
    await click(first.evaluate, 'all-objects-tab');
    const projectId = await first.evaluate('window.SQLAtlasLocal.project.id');
    await click(first.evaluate, 'export-menu-button');
    await click(first.evaluate, 'export-html');
    const portable = join(directory, 'SQL_Atlas.html');
    await savedHtml(portable);

    const { evaluate, page } = await openEditor(send, directory);
    await click(evaluate, 'save-project');
    const blank = await savedProject(join(directory, 'SQL_Atlas.lineage.json'));
    assert.equal(blank.id, projectId);
    assert.equal(blank.definitions.length, 0);
    const url = pathToFileURL(portable).href;
    await page('Page.navigate', { url });
    await waitFor(() => evaluate(`location.href === ${JSON.stringify(url)}
      && document.readyState === 'complete'
      && document.getElementById('save-status')?.textContent === 'Saved in browser'`), 'the portable editor to finish opening');
    assert.deepEqual(await evaluate(`[navigator.onLine, window.SQLAtlasLocal.project.id,
      document.getElementById('all-objects-tab').getAttribute('aria-pressed'),
      document.querySelectorAll('.graph-node').length]`), [false, projectId, 'true', 2]);
    await click(evaluate, 'field-tab');
    await assertRenderedLineage(evaluate);
  }));

test('the offline editor and its exported copy credit the author and carry the combined license', () =>
  withChrome(async (send, directory) => {
    const { page, evaluate } = await openEditor(send, directory);
    async function checkHelp() {
      await click(evaluate, 'export-menu-button');
      await click(evaluate, 'offline-help-button');
      assert.ok(await evaluate("document.getElementById('offline-help-dialog').innerText.includes('Anton Prisiazhniuk')"),
        'Help visibly credits the creator');
      const license = await readFile(new URL('../LICENSE', import.meta.url), 'utf8');
      assert.match(license, /Copyright \(c\) 2026 Anton Prisiazhniuk/);
      assert.match(license, /Commons Clause/);
      assert.equal(await evaluate("document.querySelector('#project-license pre').textContent.trim()"), license.trim());
      const notices = await evaluate("document.getElementById('offline-help-dialog').textContent");
      for (const component of ['Pyodide 0.29.0', 'CPython 3.13.2', 'SQLGlot 30.25.0']) assert.ok(notices.includes(component));
      await evaluate("document.querySelector('#offline-help-dialog button').click()");
    }
    await checkHelp();
    await click(evaluate, 'export-menu-button');
    await click(evaluate, 'export-html');
    const destination = join(directory, 'SQL_Atlas.html');
    await savedHtml(destination);
    const url = pathToFileURL(destination).href;
    await page('Page.navigate', { url });
    await waitFor(() => evaluate(`location.href === ${JSON.stringify(url)}
      && document.readyState === 'complete' && document.getElementById('save-status')?.textContent === 'Saved in browser'`),
      'the exported editor with its notices');
    await checkHelp();
  }));

const draftPath = '#graph-edges path.draft-link';

async function openDraftProject(page, evaluate, filename, project) {
  await writeFile(filename, JSON.stringify(project));
  await setFiles(page, '#project-file', [filename]);
  await waitFor(() => evaluate(`(() => {
    const error = document.querySelector('#toast.error:not([hidden])');
    if (error) throw new Error(error.textContent);
    return document.getElementById('toast').textContent === 'Project opened';
  })()`), 'the saved planning project');
}

test('draft status follows the exact SQL value mapping, including database, columns and role', () =>
  withChrome(async (send, directory) => {
    const { page, evaluate } = await openEditor(send, directory);
    const target = 'South.dbo.Plan';
    const before = `select case when n.Units > 0 then s.Units else n.Code end as Quantity,
        n.Units as Marker
    from North.dbo.Stock as n cross join South.dbo.Stock as s`;
    const source = { source: 'north.dbo.stock', source_column: 'Units' };
    const destination = { target: 'south.dbo.plan', target_column: 'Quantity' };
    const project = { id: 'draft-status', name: 'Draft status', format_version: 1,
      view: { graphMode: 'all' }, draft_links: [{ id: 'plan-1', ...source, ...destination }],
      definitions: [
        { sql: 'create table North.dbo.Stock (Units int, Code int);' },
        { sql: 'create table South.dbo.Stock (Units int);' },
        { sql: `create view ${target} as ${before};` },
      ] };
    await openDraftProject(page, evaluate, join(directory, 'status.lineage.json'), project);
    const status = async () => {
      assert.ok(await evaluate("!!document.getElementById('manage-links')"), 'the saved plan can be inspected');
      await click(evaluate, 'manage-links');
      const message = await evaluate("document.getElementById('draft-list-dialog').innerText");
      await pressEditorKey(page, 'Escape');
      return message;
    };
    const paths = () => evaluate(`document.querySelectorAll('${draftPath}').length`);
    assert.equal(await paths(), 1, 'a condition, a different column and the other database do not establish the plan');
    assert.doesNotMatch(await status(), /Established by SQL/i);
    await submitSql(evaluate, `alter view ${target} as select Units + 1 as Quantity from North.dbo.Stock;`);
    assert.match((await importResult(evaluate)).message, /established 1 draft connection/i);
    assert.equal(await paths(), 0);
    assert.match(await status(), /Established by SQL/i);
    await submitSql(evaluate, `alter view ${target} as ${before};`);
    assert.ok((await importResult(evaluate)).message);
    assert.equal(await paths(), 1, 'removing SQL evidence brings the draft line back');
    assert.doesNotMatch(await status(), /Established by SQL/i);
  }));

test('reciprocal draft arrows can each be selected on the canvas and a duplicate edit keeps the plan', () =>
  withChrome(async (send, directory) => {
    const { page, evaluate } = await openEditor(send, directory);
    await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const up = 'demo.dbo.intake', down = 'demo.dbo.ledger';
    const links = [
      { id: 'forward', source: up, source_column: 'Units', target: down, target_column: 'Total' },
      { id: 'reverse', source: down, source_column: 'Total', target: up, target_column: 'Units' },
    ];
    await openDraftProject(page, evaluate, join(directory, 'reciprocal.lineage.json'), {
      id: 'draft-cycle', name: 'Reciprocal plans', format_version: 1, draft_links: links,
      definitions: [{ sql: 'create table Demo.dbo.Intake (Units int);' }, { sql: 'create table Demo.dbo.Ledger (Total int);' }],
      view: { graphMode: 'all' },
    });
    await click(evaluate, 'fit-graph');
    for (const link of links) {
      const point = await evaluate(`(() => {
        const hit = document.querySelector('#graph-edges .hit[data-source="' + ${JSON.stringify(link.source)} + '"]');
        const middle = hit.getPointAtLength(hit.getTotalLength() / 2).matrixTransform(hit.getScreenCTM());
        return { x: middle.x, y: middle.y };
      })()`);
      await page('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
      await page('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
      assert.equal(await evaluate("document.getElementById('draft-source').value"), link.source,
        'clicking the middle of each arrow opens that direction');
      if (link.id === 'forward') {
        await chooseOption(evaluate, 'draft-source', down);
        await chooseOption(evaluate, 'draft-target', up);
        await chooseOption(evaluate, 'draft-source-column', 'Total');
        await chooseOption(evaluate, 'draft-target-column', 'Units');
        await click(evaluate, 'save-draft-link');
        await waitFor(() => evaluate("!document.getElementById('draft-error').hidden"), 'a duplicate direction error');
        assert.deepEqual(await evaluate('SQLAtlasLocal.project.draft_links'), links);
      }
      await click(evaluate, 'cancel-draft');
    }
    await evaluate(`document.querySelector('.object-item[data-object="demo.dbo.ledger"]').click();
      document.querySelector('#column-list [data-column="Total"]').click()`);
    assert.equal(await evaluate("document.querySelectorAll('.graph-node').length"), 2);
    assert.equal(await evaluate(`document.querySelectorAll('${draftPath}').length`), 2);
    assert.match(await evaluate("document.getElementById('selection-description').textContent"), /2 draft connections/i);
  }));

test('a draft keeps its column when SQL changes the spelling to equivalent uppercase', () =>
  withChrome(async (send, directory) => {
    const { page, evaluate } = await openEditor(send, directory);
    const link = { id: 'street-plan', source: 'demo.dbo.address', source_column: 'Straße',
      target: 'demo.dbo.delivery', target_column: 'Street' };
    await openDraftProject(page, evaluate, join(directory, 'case.lineage.json'), {
      id: 'draft-column-case', name: 'Planning deliveries', format_version: 1, draft_links: [link],
      definitions: [
        { sql: 'create table Demo.dbo.Address ([Straße] nvarchar(80));' },
        { sql: 'create table Demo.dbo.Delivery (Street nvarchar(80));' },
      ], view: { graphMode: 'all' },
    });
    await submitSql(evaluate, `
create table Demo.dbo.Address ([STRASSE] nvarchar(80));
insert into Demo.dbo.Delivery (Street)
select [STRASSE] from Demo.dbo.Address;`);
    assert.match((await importResult(evaluate)).message, /established 1 draft connection/i);
    await click(evaluate, 'manage-links');
    await evaluate("document.querySelector('#draft-list-dialog [data-edit-link]').click()");
    assert.deepEqual(await evaluate(`[
      document.getElementById('draft-status').textContent,
      document.getElementById('draft-source-column').value]`), ['Established by SQL', 'STRASSE']);
  }));

test('a missing draft endpoint stays editable after guided removal and project reopen', () =>
  withChrome(async (send, directory) => {
    const { page, evaluate } = await openEditor(send, directory);
    const link = { id: 'repair', source: 'demo.dbo.stock', source_column: 'Units',
      target: 'demo.dbo.plan', target_column: 'Quantity' };
    const project = { id: 'draft-repair', name: 'Draft repair', format_version: 1,
      view: { graphMode: 'all' }, draft_links: [link], definitions: [
        { sql: 'create table Demo.dbo.Stock (Units int);' },
        { sql: 'create table Demo.dbo.Plan (Quantity int);' },
        { sql: 'create table Demo.dbo.NextStock (Boxes int);' },
      ] };
    await openDraftProject(page, evaluate, join(directory, 'repair.lineage.json'), project);
    await evaluate(`document.querySelector('.object-item[data-object="demo.dbo.stock"]').click()`);
    await click(evaluate, 'remove-object');
    await waitFor(() => evaluate("!document.getElementById('confirm-removal').disabled"), 'the removal preview');
    assert.match(await evaluate("document.getElementById('removal-impact').innerText"), /draft/i);
    await click(evaluate, 'confirm-removal');
    await waitFor(() => evaluate("!document.getElementById('remove-dialog').open"), 'removing the source');
    assert.equal(await evaluate(`document.querySelectorAll('${draftPath}').length`), 0);
    await click(evaluate, 'save-project');
    const filename = join(directory, 'SQL_Atlas.lineage.json');
    assert.deepEqual((await savedProject(filename)).draft_links, [link]);
    const reopened = await openEditor(send, directory);
    await setFiles(reopened.page, '#project-file', [filename]);
    await waitFor(() => reopened.evaluate("document.getElementById('toast').textContent === 'Project opened'"), 'the saved missing endpoint');
    await click(reopened.evaluate, 'manage-links');
    assert.match(await reopened.evaluate("document.getElementById('draft-list-dialog').innerText"), /Missing endpoint/i);
    await reopened.evaluate("document.querySelector('#draft-list-dialog [data-edit-link]').click()");
    await chooseOption(reopened.evaluate, 'draft-source', 'demo.dbo.nextstock');
    await chooseOption(reopened.evaluate, 'draft-source-column', 'Boxes');
    await saveDraft(reopened.evaluate);
    assert.equal(await reopened.evaluate(`document.querySelectorAll('${draftPath}').length`), 1);
    await reopened.evaluate("document.querySelector('#draft-list-dialog [data-edit-link]').click()");
    await click(reopened.evaluate, 'delete-draft-link');
    await waitFor(() => reopened.evaluate('SQLAtlasLocal.project.draft_links.length === 0'), 'deleting the repaired plan');
    assert.equal(await reopened.evaluate(`document.querySelectorAll('${draftPath}').length`), 0);
  }));

async function dragDraft(page, evaluate, source, target) {
  assert.ok(await evaluate("!!document.getElementById('draw-link')"), 'the graph offers drawing a connection');
  await click(evaluate, 'draw-link');
  const center = id => evaluate(`(() => {
    const card = document.querySelector('#graph-nodes [data-object="' + ${JSON.stringify(id)} + '"] .node-box');
    const box = card.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  const start = await center(source);
  const end = await center(target);
  await page('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, button: 'left', clickCount: 1 });
  await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: (start.x + end.x) / 2,
    y: (start.y + end.y) / 2, buttons: 1 });
  assert.ok(await evaluate("!!document.querySelector('#graph .draft-preview')"), 'the line follows the drag');
  await page('Input.dispatchMouseEvent', { type: 'mouseMoved', ...end, buttons: 1 });
  await page('Input.dispatchMouseEvent', { type: 'mouseReleased', ...end, button: 'left', clickCount: 1 });
  assert.ok(await evaluate("document.getElementById('draft-dialog').open"));
  assert.deepEqual(await evaluate("['draft-source', 'draft-target'].map(id => document.getElementById(id).value)"),
    [source, target]);
}

async function saveDraft(evaluate) {
  await click(evaluate, 'save-draft-link');
  await waitFor(() => evaluate(`(() => {
    const error = document.querySelector('#draft-error:not([hidden])');
    if (error?.textContent) throw new Error(error.textContent);
    return !document.getElementById('draft-dialog').open;
  })()`), 'saving the manual connection');
}

test('draft lineage can be drawn, edited and reopened from JSON, autosave and portable HTML', () =>
  withChrome(async (send, directory) => {
    const { page, evaluate } = await openEditor(send, directory);
    await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await submitSql(evaluate, `
create table North.dbo.Stock (Units int, Boxes int);
create table South.dbo.Plan (Quantity int, Code int);`);
    assert.ok((await importResult(evaluate)).message);
    const nodeCount = () => evaluate("document.querySelectorAll('#graph-nodes .graph-node').length");
    const paths = () => evaluate(`document.querySelectorAll('${draftPath}').length`);
    await dragDraft(page, evaluate, 'north.dbo.stock', 'south.dbo.plan');
    await chooseOption(evaluate, 'draft-source-column', 'Boxes');
    await chooseOption(evaluate, 'draft-target-column', 'Quantity');
    await saveDraft(evaluate);
    assert.equal(await paths(), 1);
    assert.equal(await evaluate('SQLAtlasLocal.project.snapshot.column_edges.length'), 0);
    const id = await evaluate('SQLAtlasLocal.project.draft_links[0].id');
    const editLine = () => evaluate(`document.querySelector('${draftPath}').parentNode.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    await editLine();
    await chooseOption(evaluate, 'draft-source-column', 'Units');
    await pressEditorKey(page, 'Escape');
    assert.equal(await evaluate('SQLAtlasLocal.project.draft_links[0].source_column'), 'Boxes');
    await editLine();
    await chooseOption(evaluate, 'draft-source-column', 'Units');
    await saveDraft(evaluate);

    const expected = [{ id, source: 'north.dbo.stock', source_column: 'Units',
      target: 'south.dbo.plan', target_column: 'Quantity' }];
    assert.deepEqual(await evaluate('SQLAtlasLocal.project.draft_links'), expected);
    await evaluate(`document.querySelector('.object-item[data-object="south.dbo.plan"]').click();
      document.querySelector('#column-list [data-column="Quantity"]').click()`);
    assert.equal(await paths(), 1);
    assert.equal(await nodeCount(), 2);
    assert.match(await evaluate("document.getElementById('lineage-details').innerText"), /Draft[\s\S]*Units/i);
    await chooseOption(evaluate, 'field-select', 'Code');
    assert.equal(await paths(), 0, 'a plan for Quantity stays out of the trace for Code');
    await chooseOption(evaluate, 'field-select', 'Quantity');
    await click(evaluate, 'save-project');
    const filename = join(directory, 'SQL_Atlas.lineage.json');
    const saved = await savedProject(filename);
    assert.equal(saved.format_version, 1);
    assert.deepEqual(saved.draft_links, expected);
    assert.deepEqual(saved.snapshot.object_edges, []);
    assert.equal(saved.view.field, 'Quantity');
    await click(evaluate, 'export-menu-button');
    await click(evaluate, 'export-html');
    const portable = join(directory, 'SQL_Atlas.html');
    await savedHtml(portable);
    await page('Page.reload');
    await waitFor(() => paths().then(count => count === 1), 'the draft from browser autosave');
    const reopened = await openEditor(send, directory);
    await setFiles(reopened.page, '#project-file', [filename]);
    await waitFor(() => reopened.evaluate(`!!document.querySelector('${draftPath}')`), 'reopening the saved draft');
    assert.deepEqual(await reopened.evaluate('SQLAtlasLocal.project.draft_links'), expected);
    const portableUrl = pathToFileURL(portable).href;
    await reopened.page('Page.navigate', { url: portableUrl });
    await waitFor(() => reopened.evaluate(`location.href === ${JSON.stringify(portableUrl)}
      && document.readyState === 'complete' && !!document.querySelector('${draftPath}')`), 'the portable draft');
    assert.deepEqual(await reopened.evaluate('[navigator.onLine, SQLAtlasLocal.project.draft_links]'), [false, expected]);
    await submitSql(reopened.evaluate,
      'insert into South.dbo.Plan (Quantity) select Units from North.dbo.Stock;');
    assert.ok((await importResult(reopened.evaluate)).message);
    assert.equal(await reopened.evaluate(`document.querySelectorAll('${draftPath}').length`), 0);
    assert.equal(await reopened.evaluate("document.querySelectorAll('#graph-edges .edge.value').length"), 1);
    assert.match(await reopened.evaluate("document.getElementById('lineage-details').innerText"), /Established by SQL/i);
    assert.deepEqual(await reopened.evaluate('SQLAtlasLocal.project.draft_links'), expected);
  }));
