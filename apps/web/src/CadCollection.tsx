import { Box, Container, Grid, Group, NavLink, Paper, Stack, Table, Text, VisuallyHidden } from '@mantine/core';
import type { ReactNode } from 'react';
import './cad-library.css';

type CollectionRow = {
  id: string;
  name: string;
  detail?: ReactNode;
  updated: string;
  action?: ReactNode;
};

export function CadCollectionLayout({ creation, content }: { creation: ReactNode; content: ReactNode }) {
  return <main className="cad-collection scrollable">
    <Container size={1280}>
      <Grid gap={{ base: 12, md: 20 }} align="flex-start">
        <Grid.Col span={{ base: 12, md: 4, xl: 3 }}>
          <Paper withBorder p={{ base: 'md', md: 'lg' }} className="cad-collection-panel">{creation}</Paper>
        </Grid.Col>
        <Grid.Col span={{ base: 12, md: 8, xl: 9 }}>
          <Paper withBorder p={{ base: 'md', md: 'lg' }} className="cad-collection-panel">{content}</Paper>
        </Grid.Col>
      </Grid>
    </Container>
  </main>;
}

export function CadCollectionRows({ rows, compact, onOpen, icon, dataLabel = 'Название' }: {
  rows: readonly CollectionRow[];
  compact: boolean;
  onOpen: (id: string) => void;
  icon: ReactNode;
  dataLabel?: string;
}) {
  function link(row: CollectionRow) {
    const detail = compact ? <Stack component="span" gap={2}>{row.detail}<Text component="span" size="xs" c="dimmed">{row.updated}</Text></Stack>
      : row.detail;
    return <NavLink component="button" type="button" className="cad-collection-link" aria-label={row.name}
      leftSection={<Box component="span" c="dimmed" aria-hidden="true">{icon}</Box>}
      label={<Text component="span" size="sm" fw={600} lineClamp={2} title={row.name}>{row.name}</Text>}
      description={detail} onClick={() => onOpen(row.id)} />;
  }

  if (compact) return <Stack gap={0} role="list" aria-label={dataLabel} className="cad-collection-mobile">
    {rows.map(row => <Group key={row.id} gap="xs" wrap="nowrap" role="listitem" className="cad-collection-mobile-row">
      {link(row)}{row.action}
    </Group>)}
  </Stack>;

  const hasActions = rows.some(row => row.action !== undefined);
  return <Table layout="fixed" withRowBorders highlightOnHover highlightOnHoverColor="var(--hover)" borderColor="var(--line)"
    verticalSpacing="xs" horizontalSpacing="sm"
    aria-label={dataLabel} className="cad-collection-table">
    <Table.Thead>
      <Table.Tr>
        <Table.Th scope="col">{dataLabel}</Table.Th>
        <Table.Th scope="col" className="cad-collection-updated">Изменено</Table.Th>
        {hasActions && <Table.Th scope="col" className="cad-collection-actions"><VisuallyHidden>Действия</VisuallyHidden></Table.Th>}
      </Table.Tr>
    </Table.Thead>
    <Table.Tbody>
      {rows.map(row => <Table.Tr key={row.id}>
        <Table.Td className="cad-collection-name-cell">{link(row)}</Table.Td>
        <Table.Td><Text size="sm" c="dimmed" truncate>{row.updated}</Text></Table.Td>
        {hasActions && <Table.Td className="cad-collection-action-cell">{row.action}</Table.Td>}
      </Table.Tr>)}
    </Table.Tbody>
  </Table>;
}
