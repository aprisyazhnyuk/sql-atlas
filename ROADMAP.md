# SQL Atlas Roadmap

## Baseline

- Keep the readable HTML, CSS, JavaScript, and Python sources in local Git.
- Rebuild one self-contained offline editor from local assets.
- Cover the synthetic `orders.amount → order_totals.gross_amount` save-and-reopen flow in Chrome.

## INSERT INTO … SELECT

- Map T-SQL SELECT expressions by position to explicit columns on a defined target table.
- Preserve the INSERT statements and their lineage across save and reopen.

## Tester feedback

### 1. Make SQL import understandable

The import dialog explains how definitions and INSERT mappings build column lineage. It includes the Products constants example, name-resolution guidance and a multi-file SSMS example. Import results distinguish definitions, mappings and skipped statements. Chrome regression coverage exercises constants, name resolution, saved names and rejection of a mixed import.

### 2. Improve SQL editing

Both SQL text boxes support four-space Tab indentation, Shift+Tab outdent on the current or selected lines, and automatic indentation on Enter. Esc followed by Tab or Shift+Tab moves keyboard focus out of the text box.

### 3. Improve graph navigation

Incoming arrows use separate attachment points for each source and role. The legend sits above the canvas and includes the root diamond and dotted row-filter arrow. **All objects** includes disconnected objects and cross-database dependencies. Cards show their database and schema. Switching back to **Columns** restores the focused trace. The current graph view and layout travel with the saved project.

### 4. Manage objects visually

**Remove object…** previews the columns, downstream definitions and individual INSERTs affected by removal. **New object** and **Edit visually…** provide table and single-source view forms with T-SQL preview and validation. Views support source selection, columns and output aliases. SQL outside the form is preserved or opened in the full SQL editor. Removing a form row changes a column definition.

### 5. Draw connections

**Draw connection** lets you plan a flow from a source column to a destination column. A plum dash-dot arrow marks the draft in the graph. **Connections** lets you edit the endpoints and shows **Established by SQL** when a direct SQL value mapping matches. Plans survive reanalysis, browser autosave, project files and portable HTML. A plan with a missing endpoint can be repaired.

### Ordered backlog

Try each completed change before starting the next milestone.

6. **Decide the SQL console's scope.** Review what the project-wide **Import SQL** action already covers for creating and revising definitions. Compare an offline data sandbox with a SQL Server connection for inserting values, querying results and deleting records. Ask which behavior is wanted before choosing an execution engine.
