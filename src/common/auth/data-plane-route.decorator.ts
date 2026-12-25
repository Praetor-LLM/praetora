import { SetMetadata } from '@nestjs/common';

export const DATA_PLANE_ROUTE_KEY = 'data-plane:route';

// Marks a controller of the data plane (ADR 0023), which authenticates product API keys against
// compiled policy snapshots with its own guard. PlatformAuthGuard skips these routes so the data
// plane behaves the same in the monolith and in its own process. Lives in common/ so neither
// side imports the other.
export const DataPlaneRouteMarker = (): ClassDecorator => SetMetadata(DATA_PLANE_ROUTE_KEY, true);
