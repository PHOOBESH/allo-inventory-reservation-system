import ReservationDetail from '@/components/ReservationDetail'

export default async function ReservationPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  return <ReservationDetail reservationId={id} />
}
