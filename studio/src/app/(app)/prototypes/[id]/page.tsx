import { PrototypePage } from '@/components/prototypes/prototype-page';

export default async function PrototypeRoutePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <PrototypePage key={id} id={id} />;
}
