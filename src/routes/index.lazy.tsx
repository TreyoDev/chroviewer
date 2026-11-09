import { createLazyFileRoute, useSearch } from '@tanstack/react-router';

import { MultiviewShell } from '../modules/viewer/multiview-shell';
import { ViewerShell } from '../modules/viewer/viewer-shell';

export const Route = createLazyFileRoute('/')({
  component: ViewerRoute,
});

function ViewerRoute() {
  const search = useSearch({ from: '/' });
  if (search.multiview !== undefined) return <MultiviewShell count={search.multiview} />;
  return <ViewerShell key={search.party === undefined ? 'viewer' : `party:${search.party}`} />;
}
