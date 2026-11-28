import { useQuery } from '@tanstack/react-query';
import { supabase } from "@/integrations/supabase/client";
import { getEdgeErrorMessage } from "@/lib/edgeError";

export interface Pixel {
    id: string;
    name: string;
}

export function useAdPixels(accountId?: string) {
    const { data, isLoading, error } = useQuery({
        queryKey: ['adPixels', accountId],
        queryFn: async () => {
            if (!accountId) return [];

            // Edge list-pixels: o token Meta é resolvido no servidor pela conta.
            const { data, error } = await supabase.functions.invoke('list-pixels', {
                body: { accountId }
            });

            if (error) throw new Error(await getEdgeErrorMessage(error, error.message));
            if (data?.error) throw new Error(data.error);

            const pixels: Array<{ id: string; name?: string }> = Array.isArray(data?.pixels) ? data.pixels : [];
            return pixels.map((pixel) => ({
                id: pixel.id,
                name: pixel.name || `Pixel ${pixel.id}`
            })) as Pixel[];
        },
        enabled: !!accountId,
        staleTime: 1000 * 60 * 5, // 5 minutes cache
        retry: 2
    });

    return {
        pixels: data || [],
        isLoading,
        error: error ? (error as Error).message : null
    };
}
