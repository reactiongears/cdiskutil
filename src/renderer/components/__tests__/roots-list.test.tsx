import { useState, type ReactNode } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientProvider } from '../../ipc/client';
import { createFakeClient, type FakeClient } from '../../ipc/fake-client';
import type { FakeClientOptions } from '../../ipc/scenarios';
import { RootsList } from '../roots-list';

let client: FakeClient | null = null;

afterEach(() => {
  client?.dispose();
  client = null;
});

function Harness({
  initial,
  onChange,
}: {
  initial: string[];
  onChange?: (paths: string[]) => void;
}): ReactNode {
  const [paths, setPaths] = useState(initial);
  return (
    <RootsList
      title="Dev roots"
      description="Where repos live."
      emptyText="Nothing here yet."
      paths={paths}
      onChange={(next) => {
        setPaths(next);
        onChange?.(next);
      }}
    />
  );
}

function mount(
  initial: string[],
  options: FakeClientOptions = {},
  onChange?: (paths: string[]) => void,
): void {
  client = createFakeClient(options);
  render(
    <ClientProvider client={client}>
      <Harness initial={initial} onChange={onChange} />
    </ClientProvider>,
  );
}

describe('RootsList', () => {
  it('renders standalone with its title, description and entries', () => {
    mount(['/a', '/b']);
    expect(screen.getByRole('heading', { name: 'Dev roots' })).toBeInTheDocument();
    expect(screen.getByText('Where repos live.')).toBeInTheDocument();
    expect(screen.getByText('/a')).toBeInTheDocument();
    expect(screen.getByText('/b')).toBeInTheDocument();
  });

  it('shows the empty text when there are no entries', () => {
    mount([]);
    expect(screen.getByText('Nothing here yet.')).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('adds the folder returned by the picker', async () => {
    const onChange = vi.fn();
    mount(['/a'], { pickDirectory: '/Users/mike/Projects' }, onChange);
    await userEvent.click(screen.getByRole('button', { name: 'Add folder' }));
    await waitFor(() => expect(screen.getByText('/Users/mike/Projects')).toBeInTheDocument());
    expect(onChange).toHaveBeenCalledExactlyOnceWith(['/a', '/Users/mike/Projects']);
  });

  it('changes nothing when the picker is cancelled', async () => {
    const onChange = vi.fn();
    mount(['/a'], { pickDirectory: null }, onChange);
    await userEvent.click(screen.getByRole('button', { name: 'Add folder' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add folder' })).toBeEnabled());
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('does not add a folder that is already listed', async () => {
    const onChange = vi.fn();
    mount(['/a'], { pickDirectory: '/a' }, onChange);
    await userEvent.click(screen.getByRole('button', { name: 'Add folder' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add folder' })).toBeEnabled());
    expect(onChange).not.toHaveBeenCalled();
  });

  it('removes an entry', async () => {
    const onChange = vi.fn();
    mount(['/a', '/b'], {}, onChange);
    await userEvent.click(screen.getByRole('button', { name: 'Remove /a' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith(['/b']);
    expect(screen.queryByText('/a')).not.toBeInTheDocument();
  });
});
