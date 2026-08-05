"""A deliberately small in-memory data layer.

Two of the seeded bugs are performance bugs — an N+1 query pattern and a
missing index — and performance bugs do not raise exceptions on their own,
which would make them invisible to a sensing layer that only watches for
errors. Rather than pretend otherwise, this fake database is *instrumented*:
it enforces a per-request query budget and a per-query time limit, the way a
real service enforces a connection-pool limit and a statement timeout.

That makes the two bugs observable without making them fake — the budget is
exceeded because the code really does issue N+1 queries, and the timeout fires
because the scan really is linear over an unindexed column.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field


class QueryBudgetExceeded(RuntimeError):
    """Raised when one request issues more queries than the pool allows."""


class QueryTimeout(TimeoutError):
    """Raised when a single query exceeds the statement timeout."""


@dataclass
class Row:
    id: int
    data: dict


@dataclass
class Table:
    name: str
    rows: list[Row] = field(default_factory=list)
    indexed_columns: set[str] = field(default_factory=set)


class Database:
    QUERY_BUDGET = 20
    STATEMENT_TIMEOUT_S = 0.25
    # Cost of touching one row in an unindexed scan.
    ROW_SCAN_COST_S = 0.000_02

    def __init__(self) -> None:
        self.tables: dict[str, Table] = {}
        self.queries_this_request = 0

    def reset_request(self) -> None:
        self.queries_this_request = 0

    def create_table(self, name: str, indexed_columns: set[str] | None = None) -> Table:
        table = Table(name=name, indexed_columns=indexed_columns or {"id"})
        self.tables[name] = table
        return table

    def insert(self, table_name: str, row_id: int, data: dict) -> None:
        self.tables[table_name].rows.append(Row(id=row_id, data=data))

    def _account(self) -> None:
        self.queries_this_request += 1
        if self.queries_this_request > self.QUERY_BUDGET:
            raise QueryBudgetExceeded(
                f"request issued {self.queries_this_request} queries, "
                f"budget is {self.QUERY_BUDGET} — this looks like an N+1"
            )

    def get(self, table_name: str, row_id: int) -> dict | None:
        self._account()
        table = self.tables[table_name]
        for row in table.rows:
            if row.id == row_id:
                return row.data
        return None

    def find_by(self, table_name: str, column: str, value: object) -> list[dict]:
        self._account()
        table = self.tables[table_name]

        if column not in table.indexed_columns:
            # An unindexed lookup is a full scan, and a full scan of a big
            # table blows the statement timeout.
            elapsed = len(table.rows) * self.ROW_SCAN_COST_S
            time.sleep(min(elapsed, self.STATEMENT_TIMEOUT_S))
            if elapsed > self.STATEMENT_TIMEOUT_S:
                raise QueryTimeout(
                    f"statement timeout after {self.STATEMENT_TIMEOUT_S}s scanning "
                    f"{len(table.rows)} rows of {table_name}.{column} — no index on this column"
                )

        return [row.data for row in table.rows if row.data.get(column) == value]


db = Database()
