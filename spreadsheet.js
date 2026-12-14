function createSpreadsheetTools() {
  async function readWorksheetForSplit(file) {
    let data = await file.arrayBuffer();
    const extension = getFileExtension(file.name);
    const options = { dense: true };
    if (extension === "csv") {
      const bytes = new Uint8Array(data);
      let encoding = "utf-8";
      if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        encoding = "utf-16le";
      } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        encoding = "utf-16be";
      }

      try {
        data = new TextDecoder(encoding, { fatal: true }).decode(bytes);
        options.type = "string";
      } catch {
        // Let SheetJS handle legacy encodings.
      }
    }
    // Read XLSX sheet metadata first to avoid parsing the cells of unused sheets.
    const workbook = parseWorkbook(data, extension === "xlsx" ? { ...options, sheets: [] } : options);
    const visibleSheetNames = (workbook.SheetNames ?? []).filter((_, index) => !workbook.Workbook?.Sheets?.[index]?.Hidden);
    const sheetName = visibleSheetNames[0];

    if (!sheetName) {
      throw new Error("El archivo no contiene hojas visibles para procesar.");
    }

    const worksheet = workbook.Sheets?.[sheetName] ?? parseWorkbook(data, { ...options, sheets: sheetName }).Sheets?.[sheetName];
    if (!worksheet) {
      throw new Error("No fue posible leer la hoja visible.");
    }

    return { worksheet, sheetName, visibleSheetCount: visibleSheetNames.length };
  }

  function parseWorkbook(data, options = {}) {
    try {
      return XLSX.read(data, { type: "array", raw: false, ...options });
    } catch (error) {
      throw new Error("El archivo no es válido o no pudo leerse con SheetJS/xlsx.");
    }
  }

  function expandWorksheetRange(worksheet) {
    if (!Array.isArray(worksheet) || !worksheet["!ref"]) {
      return;
    }

    // Some Excel exporters declare a range that excludes cells present in the sheet.
    const range = XLSX.utils.decode_range(worksheet["!ref"]);
    worksheet.forEach((row, index) => {
      if (!row?.length) {
        return;
      }

      range.s.r = Math.min(range.s.r, index);
      range.e.r = Math.max(range.e.r, index);
      range.e.c = Math.max(range.e.c, row.length - 1);
      if (range.s.c > 0) {
        const firstColumn = row.findIndex((cell) => cell !== undefined);
        if (firstColumn >= 0) {
          range.s.c = Math.min(range.s.c, firstColumn);
        }
      }
    });
    worksheet["!ref"] = XLSX.utils.encode_range(range);
  }

  function getRowsFromWorksheet(worksheet) {
    const rows = XLSX.utils.sheet_to_json(worksheet, {
      header: 1,
      defval: "",
      blankrows: true,
      raw: false
    });

    if (!rows.length) {
      throw new Error("El archivo no tiene datos.");
    }

    return rows;
  }

  function normalizeRows(rows, columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0)) {
    return rows.map((row) => Array.from({ length: columnCount }, (_, index) => valueToText(row[index])));
  }

  function obtenerFilasValidas(filas) {
    if (!filas || filas.length === 0) {
      return [];
    }

    return archivoTieneEncabezado(filas) ? filas.slice(1) : filas;
  }

  function obtenerCodigoCliente(fila) {
    return limpiarCliente(fila?.[0]);
  }

  function archivoTieneEncabezado(filas) {
    const primerValorPrimeraColumna = obtenerCodigoCliente(filas?.[0]);
    return !primerValorPrimeraColumna.startsWith("1");
  }

  function separarEncabezadoYDatos(filas) {
    const tieneEncabezado = archivoTieneEncabezado(filas);

    return {
      tieneEncabezado,
      header: tieneEncabezado ? filas[0] : null,
      dataRows: obtenerFilasValidas(filas),
      columnCount: filas.reduce((max, row) => Math.max(max, row.length), 0)
    };
  }

  async function splitWorkbook(file, rowsPerFile, onProgress) {
    if (typeof XLSX === "undefined") {
      throw new Error("No se pudo cargar la librería SheetJS/xlsx. Revisa tu conexión a internet.");
    }

    onProgress("Leyendo el archivo y buscando la primera hoja visible…");
    const { worksheet, sheetName, visibleSheetCount } = await readWorksheetForSplit(file);
    onProgress(`Leyendo las filas de ${sheetName}…`);
    expandWorksheetRange(worksheet);
    const rows = getRowsFromWorksheet(worksheet);
    const firstDataRow = archivoTieneEncabezado(rows) ? 1 : 0;
    if (!rows.some((row, index) => index >= firstDataRow && rowHasData(row))) {
      throw new Error("El archivo debe contener al menos una fila de datos válida.");
    }

    onProgress("Quitando duplicados de la primera columna…");
    const seenCodes = new Set();
    const dataRows = rows.filter((row, index) => {
      if (index < firstDataRow) {
        return false;
      }
      const code = normalizarCliente(row[0]);
      if (!code) {
        return true;
      }
      if (seenCodes.has(code)) {
        return false;
      }
      seenCodes.add(code);
      return true;
    });
    const totalDataRows = dataRows.length;
    const duplicateCount = rows.length - firstDataRow - totalDataRows;
    const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
    const [header] = firstDataRow ? normalizeRows([rows[0]], columnCount) : [];
    const fileBaseName = sanitizeFileBaseName(removeFileExtension(file.name));
    const totalParts = Math.ceil(totalDataRows / rowsPerFile);
    const parts = [];
    const progressInterval = Math.ceil(totalParts / 20);
    for (let start = 0; start < totalDataRows; start += rowsPerFile) {
      const partNumber = parts.length + 1;
      if ((partNumber - 1) % progressInterval === 0) {
        const message = `Generando CSV (${partNumber} de ${totalParts})…`;
        if (totalParts === 1) {
          onProgress(message);
        } else {
          onProgress(message, partNumber - 1, totalParts);
        }
      }

      const partRows = normalizeRows(dataRows.slice(start, start + rowsPerFile), columnCount);
      const csvSections = header ? [toCsv([header]), "\r\n", toCsv(partRows)] : [toCsv(partRows)];
      parts.push({
        fileName: `${fileBaseName}_parte_${partNumber}.csv`,
        rowCount: partRows.length,
        blob: new Blob(["\ufeff", ...csvSections], { type: "text/csv;charset=utf-8;" })
      });
    }
    return { sheetName, visibleSheetCount, totalDataRows, duplicateCount, parts, fileBaseName };
  }

  function toCsv(rows) {
    return rows.map((row) => row.map(escapeCsvValue).join(",")).join("\r\n");
  }

  function escapeCsvValue(value) {
    const text = valueToText(value);
    const mustQuote = /[",\r\n]/.test(text);
    const escaped = text.replace(/"/g, "\"\"");

    return mustQuote ? `"${escaped}"` : escaped;
  }

  function valueToText(value) {
    if (value === null || value === undefined) {
      return "";
    }

    if (value instanceof Date) {
      return value.toISOString();
    }

    return String(value);
  }

  function limpiarCliente(value) {
    return valueToText(value).replace(/^\ufeff/, "").trim();
  }

  function normalizarCliente(value) {
    return limpiarCliente(value).toLowerCase();
  }

  function getFileExtension(fileName) {
    return fileName.split(".").pop().toLowerCase();
  }

  function removeFileExtension(fileName) {
    return fileName.replace(/\.[^/.]+$/, "");
  }

  function sanitizeFileBaseName(fileName) {
    const cleanName = fileName.replace(/[\\/:*?"<>|]+/g, "_").trim();
    return cleanName || "archivo";
  }

  function rowHasData(row) {
    return row.some((cell) => valueToText(cell).trim() !== "");
  }

  return {
    parseWorkbook,
    getRowsFromWorksheet,
    normalizeRows,
    obtenerFilasValidas,
    obtenerCodigoCliente,
    archivoTieneEncabezado,
    separarEncabezadoYDatos,
    toCsv,
    limpiarCliente,
    normalizarCliente,
    getFileExtension,
    removeFileExtension,
    sanitizeFileBaseName,
    rowHasData,
    splitWorkbook
  };
}
