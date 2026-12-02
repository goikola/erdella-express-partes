import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { expressWorkbookBuffer, previousMonth, secondWorkingDay } from "./send-monthly-reports.mjs";

assert.equal(secondWorkingDay(2026, 12), "2026-12-02");
assert.equal(previousMonth(2026, 12), "2026-11");
const content = await expressWorkbookBuffer([{
  date: "2026-11-30", worker: "PRUEBA", vehicle: "0000AAA", center: "Bilbondo",
  morningStart: "07:00", morningEnd: "10:00", startKm: 100, endKm: 130
}]);
const workbook = new ExcelJS.Workbook();
await workbook.xlsx.load(content);
const sheet = workbook.getWorksheet("Erdella Express");
assert.equal(sheet.getCell("H1").value, "DURACIÓN");
assert.equal(sheet.getCell("H2").numFmt, '[<0.416666666666666]"00"[h]:mm;[<4.16666666666666]"0"[h]:mm;[h]:mm');
assert.equal(sheet.getCell("H2").value.getTime() - Date.UTC(1899, 11, 30), 180 * 60_000);
assert.equal(sheet.getCell("B2").value, "PRUEBA");
assert.equal(sheet.getCell("E2").value, "Bilbondo");
console.log("Informe mensual de Express comprobado correctamente.");
