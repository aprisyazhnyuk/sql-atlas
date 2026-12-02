# SQL Atlas

SQL Atlas is an offline editor for SQL Server column lineage, created by **Anton Prisiazhniuk**. It analyzes T-SQL in the browser. Open the built HTML in Chrome to import SQL, inspect lineage, save an editable project, or export a portable editor. The interface and help are in English.

## License and credit

The original SQL Atlas code and documentation are source-available under the **MIT License with the Commons Clause v1.0**. You may use and adapt the editor, including for internal work at a company. Selling a product or service whose value comes entirely or substantially from SQL Atlas’s functionality requires separate permission from Anton Prisiazhniuk. [Full project license](LICENSE)

When distributing copies or substantial portions of SQL Atlas, retain the copyright notice, MIT terms, and Commons Clause notice. Please also credit public uses, demos, and adaptations with the linked byline **[SQL Atlas by Anton Prisiazhniuk](https://github.com/aprisyazhnyuk/sql-atlas)**.

## Build and open the offline editor

Clone this repository or download and extract its ZIP. In the folder containing `scripts/` and `vendor/`, run the following with Python 3.10 or later.

```sh
python3 scripts/build.py
```

Open `outputs/SQL_Atlas.html` directly from the filesystem. The build uses the Python standard library and the bundled runtime in `vendor/`. Building and editing require no server, package installation, or network connection. The built HTML embeds an empty project. Chrome can restore an autosave when you open the same file in the same profile. Save your project separately before replacing an editor HTML that contains project data.

## Import definitions and trace an INSERT

Open **Import SQL** from any project. Atlas analyzes SQL Server definitions and column lineage locally. An `insert into … select` records which expression supplies each target column. It creates no data rows.

For a bulk example, select two files together. The first, `schema.sql`, represents a small SSMS schema-only export. In SSMS choose **Tasks → Generate Scripts**, select the tables and views, and set **Advanced → Types of data to script → Schema only**. [Microsoft's Generate Scripts wizard](https://learn.microsoft.com/en-us/ssms/scripting/generate-and-publish-scripts-wizard)

```sql
use [Inventory]
go
set ansi_nulls on
go
create table dbo.Products (
    ProductName nvarchar(80),
    Price decimal(10, 2)
);
```

Put the following in the second file, `mappings.sql`. Set **Default database** to `Inventory` so the unqualified INSERT uses the same database as the export.

```sql
insert into Products (ProductName, Price)
select 'Keyboard', 49.99;
```

Choose **Products** under **Root object**, then select **ProductName** or **Price** under **Column lineage**. **Transformations** shows **Constant** with `'Keyboard'` or `49.99`, respectively. Each literal ends its trace at the target column. **Save project** includes the INSERT for reanalysis on reopen.

### How names resolve

Each selected file and the pasted SQL start with **Default database**, initially `FINANCE`. A blank field also uses `FINANCE`. A `use Inventory` statement changes the database for subsequent statements in that input. Atlas supplies `dbo` for an omitted schema. With the initial settings, an INSERT into `abc` therefore looks for `FINANCE.dbo.abc`. Import its `create table` with the listed columns beforehand or alongside the INSERT. To use another schema, qualify both names, for example `sales.abc`. A three-part name such as `Inventory.sales.abc` supplies both database and schema. Import settings apply to incoming SQL and preserve the names already saved in the project.

### Which SQL to include

Select or drop multiple `.sql` or `.txt` files, paste SQL, or combine both. Put `go` on a line by itself between batches and use semicolons between statements within a batch.

| Atlas behavior | T-SQL |
| --- | --- |
| Analyzes | `create table`, `create view`, `alter view`, `create or alter view`, a standalone `select` given an object name, and `insert into … select` with an explicit list of columns on a defined table. A matching definition replaces the earlier one. |
| Uses for context | `use` sets the database within one file or pasted input. |
| Skips and counts | `set`, `exec` / `execute` (including dynamic SQL), `grant` and `deny`. |
| Rejects | Other statements, including `insert … values`, `select … into`, `update`, `delete`, `merge`, `alter table` and `create procedure`. Use local, one- to three-part object names. Missing target tables, unknown target columns and mismatched INSERT column counts also fail validation. |

Each input needs at least one definition or INSERT mapping. If an SSMS export contains separate `alter table` statements for constraints, leave those out of the import. If any input is rejected, the previous graph stays available, with the files and pasted SQL still in the dialog for correction.

## Edit SQL with the keyboard

In **Import SQL** or an object's **SQL** tab, **Tab** inserts four spaces at the cursor. With text selected, it indents every touched line. **Shift+Tab** removes one indentation level from the current or selected lines. **Enter** carries the indentation before the cursor onto the new line.

Press **Esc**, then **Tab** to move focus forward or **Shift+Tab** to move back. In the object's SQL tab, **Ctrl+Enter** (**Cmd+Enter** on Mac) applies the draft.

## Manage tables and views

Choose **New object → Table** to enter its name, database, schema, column names, SQL Server types and nullability. Choose **View** to project columns from one source table or view. The order of the columns in the form sets their order in the definition. Leave an alias blank to keep the source column name. **Preview T-SQL** shows the SQL and its database context. **Apply definition** validates it against the project and updates the lineage.

For example, create a table named `Stock` with one `int` column named `Qty`. Create a view named `Shelf`, choose `Stock` as its source, and give `Qty` the alias `Available`. Preview and apply each definition. In **All objects**, select `Shelf` and then `Available` to trace it to `Stock.Qty`.

Select an existing table or view and choose **Edit visually** to revise it. For a single-source view with a filter, Atlas can change the projection while preserving the original filter text. The source is fixed when other clauses depend on it. Forms that cannot safely represent a definition, such as a join or a table with a default constraint, offer **Open SQL editor** with the original SQL. Removing a column from the form changes a column definition when you apply it. Atlas stores no data rows.

**Remove object…** opens a review before anything is removed. It lists the selected definition's columns, downstream views and affected columns, and the SQL for each affected INSERT. Confirming removes the selected definition and INSERTs that target it. Dependent definitions and INSERTs that read the object keep their SQL. A referenced object can appear as a missing source in the graph until its definition is imported or created again. **Cancel** leaves the project as it was.

## Explore the graph

Choose **All objects** at any time to see the entire project, including disconnected tables and views. Each card shows its database and schema. Hover over a connection to see both qualified names. Selecting a card opens its details. Selecting a column in those details starts a focused trace.

For a short example, paste this T-SQL into **Import SQL**.

```sql
create table North.dbo.Products (Price int);
create table South.dbo.Products (Price int);
create table South.dbo.Unused (Id int);
insert into South.dbo.Products (Price)
select Price from North.dbo.Products;
```

**All objects** shows three tables and one arrow from North's Products to South's Products. Select South's Products and then **Price** to trace that column. **Root graph** shows the root's dependencies. **Columns** returns to the last column traced for the current root. **Save project** records the current view and layout. Each exported HTML editor has its own browser autosave. Older project files reopen in their saved root or column view.

The legend sits above the canvas. A purple diamond marks the root. Solid teal lines trace values, dashed amber lines trace value conditions, and dotted blue lines with open arrowheads trace row filters. Use **Row filters** in a column trace to show them.

## Draw a planned column connection

Import two tables for a small pipeline plan.

```sql
create table dbo.Stock (Units int);
create table dbo.Plan (Quantity int);
```

Choose **Draw connection**. In **All objects**, drag from **Stock** to **Plan**, or select the two cards in that order. Choose **Units** as the source and **Quantity** as the destination, then **Save draft**. A plum dash-dot arrow shows the proposed direction. Select the arrow to edit it. You can also use **Connections → New connection** to choose both ends from a list.

Trace **Plan.Quantity** to see the planned source. When the pipeline definition is ready, import its T-SQL using the same database as the tables.

```sql
insert into dbo.Plan (Quantity)
select Units from dbo.Stock;
```

The SQL arrow now represents the mapping, and **Connections** shows **Established by SQL**. Atlas compares the direct source and destination columns each time it analyzes SQL. A filter on `Units` or a mapping into another column leaves this plan marked **Draft**. If an edit removes the matching SQL, the draft arrow returns. If an object or column disappears, the plan stays in **Connections** as **Missing endpoint** so you can repair or delete it.

Browser autosave, **Save project** and exported HTML all include the plans. Older project files open with an empty connections list.

## Run the regression tests

After building, run the following with Chrome and Node.js 20 or later.

```sh
node --test tests/save-reopen.test.mjs
```

Set `CHROME_BIN` if Chrome is installed outside its default macOS application path or the `google-chrome` command on Linux. The tests open the built file in Chrome with the network offline. They cover save/reopen for view and INSERT lineage, multi-file import, constants, target-name resolution, rejection of an invalid import, and keyboard editing. Graph tests check incoming arrow spacing at several zoom levels, legend visibility, incremental layout, cross-database connections, and a saved All objects view.

The object-management checks cover preview and cancellation, removal with dependent views and independent INSERTs, guided table and view edits, protected SQL clauses, and reopening an aliased column trace.

The connection checks draw and edit a draft in Chrome, reopen it through all three save paths, verify which SQL establishes it, and repair a plan after object removal.

## Source and provenance

- `src/web/` contains the HTML template, styles, graph UI, offline storage adapter, worker, and empty project seed.
- `src/python/lineage/` contains the recovered Python lineage analyzer and project handling code.
- `vendor/` contains the Pyodide, CPython standard library, and SQLGlot runtime assets recovered from the original HTML. The build preserves the bundled runtime and lockfile together. The offline editor includes the [third-party license texts and notices](vendor/THIRD_PARTY_NOTICES.txt).

The source artifact was `SQL_Atlas.html` with SHA-256 `5bdd65c1a17cb875e570cf28ddec96034be3805d21830dbc5a03c43ab691cfc2`. The extracted sources build a fresh copy of the editor. Generated HTML and saved projects belong outside Git.

The [project roadmap](ROADMAP.md) records the completed milestones and the remaining backlog.
