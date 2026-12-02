# Engineering Standards

## SQL Atlas

- Keep product UI, help, and documentation in English.
- Use synthetic data for examples and tests. Keep work SQL, project exports, and project data out of Git.
- Rebuild the editor with `python3 scripts/build.py` and run `node --test tests/save-reopen.test.mjs` for changes to the offline workflow.
- See `ROADMAP.md` for milestone scope.

## Core principles

- Correctness and maintainability take priority over cleverness.
- Follow existing repository conventions and configuration.
- Keep implementations as simple as the requirements permit.
- Do not change unrelated functionality.
- Preserve existing interfaces, schemas, and business logic unless explicitly requested.
- Question technically flawed requirements and explain better alternatives.
- Avoid speculative refactoring and unnecessary abstractions.

## Python

- Follow PEP 8 and existing repository formatting rules.
- If the repository has no formatter configuration, use Black-compatible formatting with an 88-character line length.
- Use `snake_case` for functions and variables, and `PascalCase` for classes.
- Prefer descriptive names over abbreviations.
- Use type hints for public functions and non-trivial interfaces when practical.
- Prefer small, cohesive functions with explicit inputs and outputs.
- Avoid unnecessary classes, inheritance, and design patterns.
- Do not introduce dependencies for functionality adequately handled by existing libraries.
- Avoid bare `except` and unnecessary broad exception handling.
- Document non-obvious business logic and assumptions.
- Avoid comments that merely restate the code.
- Write short, lowercase, single-line comments without a trailing full stop.
- Prefer familiar, straightforward constructs.
- Prefer readable, sequential code over wrapping a script in functions or classes that add little value.

## SQL

- Determine the actual SQL dialect before using dialect-specific syntax.
- Do not assume ClickHouse, PostgreSQL, and MS SQL Server are interchangeable.
- Use lowercase SQL keywords.
- Use consistent 4-space indentation.
- Prefer explicit column names and JOIN conditions.
- Use descriptive CTE names for logically distinct transformations.
- Prefer readable queries over excessive nesting.
- Document complex business rules, non-obvious joins, and assumptions.
- Avoid unnecessary subqueries, redundant transformations, and repeated logic.
- Consider performance, especially for large analytical datasets.
- Preserve the intended grain of each result.
- Check join cardinality and risks of row multiplication.
- Handle NULL values and ties in ordering deliberately.
- For time-based logic, verify date boundaries and timestamp semantics.

## Data analysis and pandas

- Prefer explicit, reproducible transformations.
- Avoid unnecessary Python loops when clear vectorized operations exist.
- Make important assumptions about data types and missing values explicit.
- Check key uniqueness and merge cardinality where relevant.
- Validate row counts and important aggregates before and after joins or transformations.
- Do not silently drop records or coerce invalid values.
- Keep business calculations understandable and independently verifiable.

## Jupyter notebooks

- Organize notebooks into clear, logically ordered cells.
- Put configurable parameters near the beginning.
- Make notebooks reproducible from a fresh kernel when feasible.
- Avoid hidden state and implicit dependencies between unrelated cells.
- Separate data loading, transformations, validation, and output.
- Do not introduce extensive frameworks or unnecessary boilerplate into analytical notebooks.
- Include validation for critical transformations.

## DAX and Power BI

- Prefer readable measures using VAR and RETURN when they improve clarity.
- Make filter context and intended granularity explicit.
- Avoid unnecessarily complex nested expressions.
- Preserve existing model relationships and business definitions.
- Consider the effects of slicers, relationships, and evaluation context.

## Testing and validation

- Use the project's existing testing and linting tools.
- Run relevant checks after meaningful changes when available.
- Add regression tests when changing behavior or fixing bugs.
- Check important edge cases, not just the happy path.
- Never claim successful execution without actual verification.
- If verification is impossible, explain what remains unverified.

## Delivery

- Implement the requested change rather than stopping at a plan.
- Keep changes focused and reviewable.
- Explain significant design decisions briefly.
- Summarize changed files, tests performed, and unresolved risks.
- Do not report hypothetical results as actual outcomes.
- Ask before adding features outside the agreed scope.
