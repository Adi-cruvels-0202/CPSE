import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToastProvider } from '../hooks/useToast';
import RiderApp from './RiderApp';
import '../styles/global.css';

/**
 * The CPSE rider app as its own page at /rider — its own build
 * (vite.rider.config.ts → dist-rider/) and session, separate from the shop
 * app, the admin portal and the customer app.
 */
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true, staleTime: 5_000 } },
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RiderApp />
      </ToastProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);
