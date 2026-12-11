"""Regenerate the synthetic Parquet cases and their PyArrow reference rows."""

import datetime as dt
from decimal import Decimal
import json
from pathlib import Path
import struct
import uuid

import pyarrow as pa
import pyarrow.parquet as pq


OUT = Path(__file__).parent / "parquet"
ROWS = 360
SAFE_INT = (1 << 53) - 1
EXPECTED = {}


def clock_text(nanos):
    seconds, fraction = divmod(nanos, 1_000_000_000)
    hours, seconds = divmod(seconds, 3600)
    minutes, seconds = divmod(seconds, 60)
    text = f"{hours:02}:{minutes:02}:{seconds:02}"
    return text + (f".{fraction:09}".rstrip("0") if fraction else "")


def convert(scalar):
    if not scalar.is_valid:
        return None
    kind = scalar.type
    if pa.types.is_integer(kind):
        value = scalar.as_py()
        return value if abs(value) <= SAFE_INT else str(value)
    if pa.types.is_timestamp(kind) or pa.types.is_time(kind):
        nanos = scalar.value * {"s": 10**9, "ms": 10**6, "us": 10**3, "ns": 1}[kind.unit]
        if pa.types.is_time(kind):
            return clock_text(nanos)
        days, nanos = divmod(nanos, 86_400 * 10**9)
        return f"{dt.date(1970, 1, 1) + dt.timedelta(days=days)} {clock_text(nanos)}"
    if pa.types.is_date(kind):
        return scalar.as_py().isoformat()
    if pa.types.is_decimal(kind):
        return format(scalar.as_py(), "f")
    if pa.types.is_map(kind):
        return [{"key": convert(pair[0]), "value": convert(pair[1])} for pair in scalar.values]
    if pa.types.is_struct(kind):
        return {field.name: convert(scalar[index]) for index, field in enumerate(kind)}
    if pa.types.is_list(kind):
        return [convert(item) for item in scalar.values]
    if isinstance(kind, pa.UuidType):
        return str(scalar.as_py())
    if pa.types.is_binary(kind) or pa.types.is_fixed_size_binary(kind):
        value = scalar.as_py()
        return "0x" + value[:32].hex() + ("…" if len(value) > 32 else "")
    return scalar.as_py()


def write(name, table, **options):
    path = OUT / f"{name}.parquet"
    defaults = dict(row_group_size=120, compression="snappy", version="2.6",
                    store_schema=False, write_statistics=False)
    pq.write_table(table, path, **(defaults | options))
    reference(name, path)


def reference(name, path):
    assert path.stat().st_size <= 40_000, (name, path.stat().st_size)
    parquet = pq.ParquetFile(path)
    truth = parquet.read()
    EXPECTED[name] = {
        "columns": truth.column_names,
        "createdBy": parquet.metadata.created_by or None,
        "rowGroups": [parquet.metadata.row_group(i).num_rows for i in range(parquet.num_row_groups)],
        "rows": [[convert(col[i]) for col in truth.columns] for i in range(truth.num_rows)],
    }


def legacy_list():
    # PyArrow writes three-level lists and hybrid levels. Build a small legacy
    # file with two-level LIST, BIT_PACKED levels, and a row split across pages.
    def varint(value):
        if value < 128:
            return bytes([value])
        return bytes([(value & 127) | 128]) + varint(value >> 7)

    def integer(value):
        return varint(value * 2 if value >= 0 else -value * 2 - 1)

    def string(value):
        data = value.encode("utf-8")
        return varint(len(data)) + data

    def sequence(kind, entries):
        return bytes([len(entries) * 16 + kind]) + b"".join(entries)

    def fields(*entries):
        result = bytearray()
        previous = 0
        for index, kind, value in entries:
            delta = index - previous
            if 1 <= delta <= 15:
                result.append(delta * 16 + kind)
            else:
                result.append(kind)
                result.extend(integer(index))
            result.extend(integer(value) if kind in (5, 6) else value)
            previous = index
        return bytes(result) + b"\0"

    def page(repetition, definitions, values):
        data = bytes([repetition, *definitions]) + struct.pack("<" + "i" * len(values), *values)
        details = fields((1, 5, 8), (2, 5, 0), (3, 5, 4), (4, 5, 4))
        return fields((1, 5, 0), (2, 5, len(data)), (3, 5, len(data)), (5, 12, details)) + data

    # Symmetric packed levels let Arrow read the old layout even where it
    # interprets the legacy bit order differently from the specification.
    pages = page(0, [0x14, 0x96], [5, 7]) + page(0x81, [0x96, 0xaa], [8, 9, 10, 11, 12, 13])
    schema = sequence(12, [
        fields((4, 8, string("schema")), (5, 5, 1)),
        fields((3, 5, 1), (4, 8, string("items")), (5, 5, 1), (6, 5, 3)),
        fields((1, 5, 1), (3, 5, 2), (4, 8, string("element"))),
    ])
    meta = fields((1, 5, 1), (2, 9, sequence(5, [integer(0), integer(4)])),
                  (3, 9, sequence(8, [string("items"), string("element")])),
                  (4, 5, 0), (5, 6, 16), (6, 6, len(pages)), (7, 6, len(pages)), (9, 6, 4))
    columns = sequence(12, [fields((2, 6, 0), (3, 12, meta))])
    groups = sequence(12, [fields((1, 9, columns), (2, 6, len(pages)), (3, 6, 14))])
    footer = fields((1, 5, 1), (2, 9, schema), (3, 6, 14), (4, 9, groups),
                    (42, 9, sequence(1, [b"\x01", b"\x02"])))
    path = OUT / "legacy-list.parquet"
    path.write_bytes(b"PAR1" + pages + footer + struct.pack("<I", len(footer)) + b"PAR1")
    reference("legacy-list", path)


def flat():
    return pa.table({
        "id": pa.array([(-1 if i % 2 else 1) * (10**16 + i) if i % 89 == 0 else i
                        for i in range(ROWS)], pa.int64()),
        "label": pa.array([None if i % 9 == 0 else f"row {i}" + (" café ✓ 😀" if i % 11 == 0 else "")
                           for i in range(ROWS)]),
        "ratio": pa.array([i / 13 for i in range(ROWS)], pa.float64()),
        "active": pa.array([None if i % 17 == 0 else i % 3 == 0 for i in range(ROWS)]),
        "category": pa.array(["red", "blue", "green"] * (ROWS // 3)).dictionary_encode(),
        "score": pa.array([i - 180 for i in range(ROWS)], pa.int32()),
        "created": pa.array([(i - 100) * 34_567 for i in range(ROWS)], pa.timestamp("us")),
        "day": pa.array([i - 180 for i in range(ROWS)], pa.date32()),
    })


def types():
    return pa.table({
        "decimal": pa.array([Decimal(i - 180).scaleb(-2) for i in range(ROWS)], pa.decimal128(10, 2)),
        "time": pa.array([i * 7_000_037 for i in range(ROWS)], pa.time64("us")),
        "ms": pa.array([(i - 180) * 1_321 for i in range(ROWS)], pa.timestamp("ms")),
        "ns": pa.array([(i - 180) * 1_000_001 for i in range(ROWS)], pa.timestamp("ns")),
        "u32": pa.array([2**32 - 1 - i for i in range(ROWS)], pa.uint32()),
        "u64": pa.array([2**64 - 1 - i for i in range(ROWS)], pa.uint64()),
        "float": pa.array([i / 7 for i in range(ROWS)], pa.float32()),
        "binary": pa.array([bytes([i % 256]) * (i % 40) for i in range(ROWS)], pa.binary()),
        "fixed": pa.array([i.to_bytes(4, "big") for i in range(ROWS)], pa.binary(4)),
        "i8": pa.array([i % 256 - 128 for i in range(ROWS)], pa.int8()),
        "i16": pa.array([i - 32768 for i in range(ROWS)], pa.int16()),
        "missing": pa.nulls(ROWS),
    })


def nested():
    messages = pa.list_(pa.struct([("role", pa.string()), ("content", pa.string())]))
    meta = pa.struct([("source", pa.string()), ("n", pa.int32())])
    return pa.table({
        "id": pa.array(range(ROWS), pa.int32()),
        "messages": pa.array([None if i % 7 == 0 else [] if i % 11 == 0 else [
            {"role": "user", "content": f"row {i}"},
            None if i % 4 == 0 else {"role": "assistant", "content": None if i % 3 == 0 else "✓"},
        ] for i in range(ROWS)], messages),
        "tags": pa.array([[None, "tag"] if i % 3 == 0 else [] if i % 3 == 1 else None
                          for i in range(ROWS)], pa.list_(pa.string())),
        "meta": pa.array([None if i % 4 == 0 else {"source": f"source {i % 5}", "n": i}
                          for i in range(ROWS)], meta),
        "pairs": pa.array([None if i % 5 == 0 else [] if i % 5 == 1 else [("a", i), ("a", None)]
                           for i in range(ROWS)], pa.map_(pa.string(), pa.int32())),
    })


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    table = flat()
    for name, codec in [("snappy", "snappy"), ("gzip", "gzip"), ("zstd", "zstd"), ("none", "none")]:
        write(f"flat-{name}", table, compression=codec)
    write("flat-v2", table, data_page_version="2.0")
    write("flat-plain", table, use_dictionary=False)
    write("small-pages", pa.table({
        "id": pa.array(range(600), pa.int32()),
        "label": [f"row {i:04} value " * 4 for i in range(600)],
    }), row_group_size=200, data_page_size=512, write_batch_size=16,
        dictionary_pagesize_limit=512, compression="gzip")
    write("delta", pa.table({
        "id": pa.array([(-1 if i % 2 else 1) * (2**62 + i**2) for i in range(ROWS)], pa.int64()),
        "length": [f"row {i}" + "!" * (i % 5) for i in range(ROWS)],
        "prefix": [f"prefix {i // 9:03} / row {i:04}" for i in range(ROWS)],
        "split": [i / 19 for i in range(ROWS)],
    }), use_dictionary=False, column_encoding={
        "id": "DELTA_BINARY_PACKED", "length": "DELTA_LENGTH_BYTE_ARRAY",
        "prefix": "DELTA_BYTE_ARRAY", "split": "BYTE_STREAM_SPLIT",
    })
    write("types", types())
    write("chat-nested", nested(), data_page_size=512, write_batch_size=16)
    write("chat-nested-v2", nested(), data_page_version="2.0", data_page_size=512, write_batch_size=16)
    write("more-types", pa.table({
        "int96": pa.array([(i - 180) * 1_000_001 for i in range(ROWS)], pa.timestamp("ns")),
        "decimal32": pa.array([Decimal(i - 180).scaleb(-2) for i in range(ROWS)], pa.decimal128(8, 2)),
        "decimal64": pa.array([Decimal(i - 180).scaleb(-5) for i in range(ROWS)], pa.decimal128(15, 5)),
        "uuid": pa.array([uuid.UUID(int=i).bytes for i in range(ROWS)], pa.uuid()),
        "lists": pa.array([None if i % 5 == 0 else [[], [i, None], None] for i in range(ROWS)],
                          pa.list_(pa.list_(pa.int32()))),
    }), use_deprecated_int96_timestamps=True, store_decimal_as_integer=True)
    write("empty", table.slice(0, 0))
    legacy_list()
    sample = b"row 12 / " * 512 + bytes(range(256)) * 3 + b"!" * 257
    (OUT / "snappy-block.bin").write_bytes(pa.Codec("snappy").compress(sample).to_pybytes())
    (OUT / "expected.json").write_text(json.dumps(EXPECTED, ensure_ascii=False, separators=(",", ":"))
                                       + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
