import { createContext, useContext } from 'react';

/**
 * MSU multiview: which tile a viewer is, inside a ?multiview page (see multiview-shell.tsx). Null for the normal
 * one-replay page. A tile draws through the shared renderer, takes only the bridge messages addressed to it, and
 * leaves the page URL alone (it is every tile's).
 */
export const TileContext = createContext<string | null>(null);
export const useTile = () => useContext(TileContext);
