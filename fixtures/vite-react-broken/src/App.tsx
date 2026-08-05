import { Dashboard } from './components/Dashboard';
import { TodoList, type Owner, type Todo } from './components/TodoList';
import { UserCard } from './components/UserCard';
import { usePolling } from './hooks/usePolling';
import { loadItems } from './api/client';
import { getApiEndpoint } from './lib/env';

const OWNERS: Owner[] = [
  { id: 1, name: 'Ada' },
  { id: 2, name: 'Grace' },
];

const TODOS: Todo[] = [
  { id: 1, title: 'Ship the thing', ownerId: 1 },
  { id: 2, title: 'Write the tests', ownerId: 2 },
  { id: 3, title: 'Delete the hack', ownerId: 2 },
];

export function App() {
  const items = usePolling(() => loadItems(getApiEndpoint('/items')), {
    intervalMs: 5000,
    enabled: true,
  });

  return (
    <Dashboard>
      <UserCard userId={1} />
      <TodoList todos={TODOS} owners={OWNERS} />
      <p>{items?.length ?? 0} items</p>
    </Dashboard>
  );
}
