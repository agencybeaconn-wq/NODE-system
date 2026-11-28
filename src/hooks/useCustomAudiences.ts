import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { getEdgeErrorMessage } from "@/lib/edgeError";

export interface CustomAudience {
    id: string;
    name: string;
    subtype: string; // CUSTOM, LOOKALIKE, WEBSITE, etc.
    approximate_count?: number;
    description?: string;
    time_created?: string;
    delivery_status?: {
        code: number;
        description: string;
    };
}

export function useCustomAudiences(accountId?: string) {
    const { data, isLoading, error, refetch } = useQuery({
        queryKey: ['customAudiences', accountId],
        queryFn: async (): Promise<CustomAudience[]> => {
            if (!accountId) return [];

            // Edge manage-custom-audiences: o token Meta é resolvido no servidor pela conta.
            const { data, error } = await supabase.functions.invoke('manage-custom-audiences', {
                body: { action: 'LIST', accountId }
            });

            if (error) throw new Error(await getEdgeErrorMessage(error, error.message));
            if (data?.error) throw new Error(data.error);

            // A LIST devolve públicos personalizados e salvos; na segmentação só entram os personalizados.
            const audiences: any[] = Array.isArray(data?.audiences) ? data.audiences : [];
            return audiences
                .filter((audience) => audience.type === 'CUSTOM')
                .map((audience) => ({
                    id: audience.id,
                    name: audience.name,
                    subtype: audience.subtype || 'CUSTOM',
                    approximate_count: audience.approximate_count,
                    description: audience.description,
                    time_created: audience.time_created,
                    delivery_status: audience.delivery_status
                }));
        },
        enabled: !!accountId,
        staleTime: 1000 * 60 * 5, // 5 minutes cache
        retry: 2
    });

    return {
        audiences: data || [],
        isLoading,
        error: error ? (error as Error).message : null,
        refetch
    };
}
