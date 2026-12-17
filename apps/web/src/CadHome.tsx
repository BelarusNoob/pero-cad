import { Button, Card, Title } from '@mantine/core';
import { ArrowRight, CircleHelp, Ruler, Upload } from 'lucide-react';
import type { MouseEvent } from 'react';

type Mode = 'cad' | 'planner';
const modes = [
  { id: 'cad', title: 'Загрузить модель', detail: 'Откройте B3D или SKP для просмотра и согласования в 3D.', icon: Upload },
  { id: 'planner', title: 'Создать проект', detail: 'Спроектируйте мебель по фото или описанию либо соберите помещение.', icon: Ruler },
] as const;

export function CadHome({ onMode, onHelp, plannerDisabled }: { onMode: (mode: Mode) => void; onHelp: () => void; plannerDisabled: boolean }) {
  function openHelp(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onHelp();
  }

  return <main className="pero-home scrollable" aria-labelledby="cad-home-title">
    <div className="pero-home-content">
      <Title order={1} id="cad-home-title">PERO CAD</Title>
      <div className="pero-home-actions">
        {modes.map(({ id, title, detail, icon: Icon }) => {
          const disabled = id === 'planner' && plannerDisabled;
          return <Card component="button" type="button" key={id} withBorder disabled={disabled}
            className="pero-home-card" aria-labelledby={`mode-${id}-title`}
            aria-describedby={disabled ? undefined : id === 'planner' ? 'mode-planner-status mode-planner-detail' : `mode-${id}-detail`}
            onClick={() => onMode(id)}>
            <span className="pero-home-card-icons">
              <span className="pero-home-card-icon"><Icon size={23} aria-hidden="true" /></span>
              {!disabled && <ArrowRight size={19} aria-hidden="true" />}
            </span>
            <strong id={`mode-${id}-title`} className="pero-home-card-title">{disabled ? 'Конструктор · В разработке' : title}</strong>
            {!disabled && id === 'planner' && <span id="mode-planner-status" className="pero-home-card-status">В разработке</span>}
            {!disabled && <span id={`mode-${id}-detail`} className="pero-home-card-description">{detail}</span>}
          </Card>;
        })}
      </div>
      <Button component="a" href="/?help=1" variant="subtle" className="pwa-help-home-link" onClick={openHelp}
        leftSection={<CircleHelp size={17} aria-hidden="true" />}>Справка и установка</Button>
    </div>
  </main>;
}
