export const catalogPlacementGroupId = (id: string) => `room-context/catalog/${id}`;
export const catalogPlacementPartId = (id: string) => `${catalogPlacementGroupId(id)}/part`;
