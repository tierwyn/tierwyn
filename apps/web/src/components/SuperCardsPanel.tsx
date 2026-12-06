import { useState, useEffect, useCallback } from 'react';
import type { SuperCardDto, Project, AgentProfile } from '@tierwyn/shared';
import { listSuperCards } from '../api.js';
import { SuperCardView } from './SuperCardView.js';

export interface SuperCardsPanelProps {
  conversationId: string;
  projects: Project[];
  profiles: AgentProfile[];
  refreshKey?: number;
  onSelectConversation?: (conversationId: string) => void;
}

export function SuperCardsPanel({
  conversationId,
  projects,
  profiles,
  refreshKey = 0,
  onSelectConversation,
}: SuperCardsPanelProps) {
  const [cards, setCards] = useState<SuperCardDto[]>([]);

  const load = useCallback(() => {
    const ac = new AbortController();
    listSuperCards({ conversationId, status: 'proposed' }, ac.signal)
      .then((res) => setCards(res.cards))
      .catch(() => {});
    return () => ac.abort();
  }, [conversationId]);

  useEffect(() => {
    return load();
  }, [load, refreshKey]);

  if (cards.length === 0) return null;

  return (
    <div className="px-3 pt-2 space-y-2 max-h-[50vh] overflow-y-auto border-t border-zinc-800 bg-zinc-950/70">
      {cards.map((card) => (
        <SuperCardView
          key={card.id}
          card={card}
          projects={projects}
          profiles={profiles}
          onSelectConversation={onSelectConversation}
          onSettled={load}
        />
      ))}
    </div>
  );
}
