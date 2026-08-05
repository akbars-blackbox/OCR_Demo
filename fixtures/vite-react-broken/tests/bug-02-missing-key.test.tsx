import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { TodoList, type Owner, type Todo } from '../src/components/TodoList';

const OWNERS: Owner[] = [{ id: 2, name: 'Grace' }];

const TODOS: Todo[] = [
  { id: 1, title: 'Ship the thing', ownerId: 1 },
  { id: 2, title: 'Write the tests', ownerId: 2 },
];

describe('TodoList', () => {
  it('drops a row cleanly when its todo is removed', () => {
    // Owner 1 is loaded for the first render and unloaded for the second,
    // alongside the todo that referenced it — a normal "that item went away"
    // update.
    const { rerender } = render(
      <TodoList todos={TODOS} owners={[{ id: 1, name: 'Ada' }, ...OWNERS]} />,
    );

    rerender(<TodoList todos={TODOS.slice(1)} owners={OWNERS} />);

    expect(document.querySelector('[data-testid="todo-1"]')).toBeNull();
  });
});
