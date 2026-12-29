import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
    plugins: [react()],
    server: {
        port: 3000,
        // o modo offline importa server/data/pokedex.json (a mesma pokédex do servidor)
        fs: { allow: ['..'] },
    },
});
