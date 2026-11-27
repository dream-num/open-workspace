---
name: sheets
description: Reading and changing spreadsheets in Open Workspace - cells, ranges, sheet names, formulas, inserting rows and columns. Read it before writing to a sheet.
metadata:
  version: "{{version}}"
  audience: everyone
---

# Spreadsheets

Open Workspace {{version}}. A spreadsheet is a file of kind `sheet`; find it with `capability:drive.file.list` and use its id.

## Read first

- `capability:office.sheet.read` with only the `id` answers with the workbook's sheets (each with how far its content reaches), the first sheet's content, and its formulas by cell. Read it before you write: it tells you the sheet names there are.
- Give `sheet` to read another sheet and `range` (`A1:D20`, `B2`) for part of one.

## Write

- `capability:office.sheet.write` puts `rows` (a list of rows, each a list of cells from left to right) at `cell` (`B2`; A1 when left out) on `sheet` (the first when left out).
- A cell is text, a number, true or false, or null to empty it. Text that starts with `=` is a formula, worked out on the server: read back to see its value.
- A sheet name that does not exist adds that sheet. Check the names with `capability:office.sheet.read` first, so that a typing mistake does not add a sheet nobody asked for.
- Writing the same rows to the same place again changes nothing more.

## Change the shape

- `capability:office.sheet.reshape` with `change`: `insert_rows`, `delete_rows` (`at` a row number from 1), `insert_columns`, `delete_columns` (`at` a column letter), with `count`; `add_sheet`, `rename_sheet` (`name`), `delete_sheet`.
- Formulas that point at moved cells follow them. Deleting rows, columns or a sheet cannot be undone by you: do it only when the person asked.

## When it is refused

A sheet name that does not exist is refused by reading and reshaping, with `detail.allowed.sheet` listing the sheets there are and a hint to read the workbook first. A cell that is not a cell (`nonsense`) or rows that are not lists of cells are refused with what is wrong.
