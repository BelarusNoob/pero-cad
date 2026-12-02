import { Card, Title } from '@mantine/core';
import { ArrowRight, Ruler, Upload } from 'lucide-react';

type Mode = 'cad' | 'planner';
const modes = [
  { id: 'cad', title: 'Загрузить модель', detail: 'Откройте B3D или SKP для просмотра и согласования в 3D.', icon: Upload },
  { id: 'planner', title: 'Создать проект', detail: 'Задайте помещение и соберите мебель вручную или с ИИ.', icon: Ruler },
] as const;

export function CadHome({ onMode }: { onMode: (mode: Mode) => void }) {
  return <main className="pero-home scrollable" aria-labelledby="cad-home-title">
    <div className="pero-home-content">
      <Title order={1} id="cad-home-title">PERO CAD</Title>
      <div className="pero-home-actions">
        {modes.map(({ id, title, detail, icon: Icon }) => <Card component="button" type="button" key={id} withBorder
          className="pero-home-card" aria-labelledby={`mode-${id}-title`} aria-describedby={`mode-${id}-detail`} onClick={() => onMode(id)}>
          <span className="pero-home-card-icons">
            <span className="pero-home-card-icon"><Icon size={23} aria-hidden="true" /></span>
            <ArrowRight size={19} aria-hidden="true" />
          </span>
          <strong id={`mode-${id}-title`} className="pero-home-card-title">{title}</strong>
          <span id={`mode-${id}-detail`} className="pero-home-card-description">{detail}</span>
        </Card>)}
      </div>
    </div>
  </main>;
}
