import { useState } from 'react';

export interface Todo {
  id: number;
  title: string;
  ownerId: number;
}

export interface Owner {
  id: number;
  name: string;
}

/**
 * SEEDED BUG 02 — missing key prop causing stale render.
 *
 * Rows are keyed by array index, so removing an item does not remount the rows
 * after it — React reuses the same component instance with different props.
 * `TodoRow` snapshots its todo into state on mount, which with a stable key
 * would be re-created on remount but here survives the removal, so the row
 * keeps looking up an owner for a todo that is no longer in the list.
 * Do not fix.
 */
export function TodoList({ todos, owners }: { todos: Todo[]; owners: Owner[] }) {
  return (
    <ul className="todo-list">
      {todos.map((todo, index) => (
        <TodoRow key={index} todo={todo} owners={owners} />
      ))}
    </ul>
  );
}

function TodoRow({ todo, owners }: { todo: Todo; owners: Owner[] }) {
  const [snapshot] = useState(todo);
  const owner = lookupOwner(owners, snapshot.ownerId);
  return (
    <li data-testid={`todo-${snapshot.id}`}>
      {snapshot.title} — {owner.name}
    </li>
  );
}

export function lookupOwner(owners: Owner[], ownerId: number): Owner {
  const owner = owners.find((o) => o.id === ownerId);
  if (!owner) {
    throw new Error(`No owner ${ownerId} is loaded for this list`);
  }
  return owner;
}
