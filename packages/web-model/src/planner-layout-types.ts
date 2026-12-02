import type { PlannerDimensions, PlannerTemplateId } from './planner-catalog-types.js';
import type { PlannerRoom } from './planner-room-schema.js';

export interface PlannerBlockInstance {
  id: string;
  templateId: PlannerTemplateId;
  templateVersion: number;
  dimensions: PlannerDimensions;
  wall: string;
  offsetMm: number;
  elevationMm: number;
}

export interface PlannerBlockPlacement {
  pose: { x: number; y: number; z: number; yaw: 0 | 90 | 180 | 270 };
  min: [number, number, number];
  max: [number, number, number];
}

/** Низ переднего левого угла блока и габариты в закрытом положении. */
export function plannerBlockPlacement(room: Pick<PlannerRoom, 'widthMm' | 'depthMm'>,
  block: PlannerBlockInstance): PlannerBlockPlacement {
  const { widthMm: width, heightMm: height, depthMm: depth } = block.dimensions;
  const { widthMm: roomWidth, depthMm: roomDepth } = room;
  const { offsetMm: offset, elevationMm: bottom } = block;
  const end = offset + width, top = bottom + height;
  switch (block.wall) {
    case 'back':
      return {
        pose: { x: offset, y: bottom, z: roomDepth - depth, yaw: 0 },
        min: [offset, bottom, roomDepth - depth], max: [end, top, roomDepth],
      };
    case 'right':
      return {
        pose: { x: roomWidth - depth, y: bottom, z: roomDepth - offset, yaw: 90 },
        min: [roomWidth - depth, bottom, roomDepth - end], max: [roomWidth, top, roomDepth - offset],
      };
    case 'front':
      return {
        pose: { x: roomWidth - offset, y: bottom, z: depth, yaw: 180 },
        min: [roomWidth - end, bottom, 0], max: [roomWidth - offset, top, depth],
      };
    case 'left':
      return {
        pose: { x: depth, y: bottom, z: offset, yaw: 270 },
        min: [0, bottom, offset], max: [depth, top, end],
      };
  }
  throw new Error('В прямоугольном помещении нет выбранной стены.');
}
