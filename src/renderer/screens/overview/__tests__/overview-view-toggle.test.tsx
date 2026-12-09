import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildFixtureScan } from '../../../ipc/fixtures';
import { useScanStore } from '../../../state/scan-store';
import { useSettingsStore } from '../../../state/settings-store';
import { useUiStore } from '../../../state/ui-store';
import { OverviewScreen } from '../overview-screen';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();
const initialSettings = useSettingsStore.getState();

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  useScanStore.setState(initialScan, true);
  useSettingsStore.setState(initialSettings, true);
  const result = buildFixtureScan();
  useScanStore.setState({
    result,
    status: 'ready',
    scannedAt: result.scannedAt,
    currentLoaded: true,
  });
});

describe('Overview Chart/List toggle', () => {
  it('starts on the chart and switches to the tree table and back', () => {
    render(<OverviewScreen />);
    const chart = screen.getByRole('button', { name: 'Chart' });
    const list = screen.getByRole('button', { name: 'List' });
    expect(chart).toHaveAttribute('aria-pressed', 'true');
    expect(list).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('region', { name: 'Disk usage map' })).toBeInTheDocument();
    expect(screen.queryByRole('treegrid')).not.toBeInTheDocument();

    fireEvent.click(list);

    expect(list).toHaveAttribute('aria-pressed', 'true');
    expect(chart).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('treegrid', { name: 'Disk usage by size' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Disk usage map' })).not.toBeInTheDocument();

    fireEvent.click(chart);
    expect(screen.getByRole('region', { name: 'Disk usage map' })).toBeInTheDocument();
    expect(screen.queryByRole('treegrid')).not.toBeInTheDocument();
  });
});
