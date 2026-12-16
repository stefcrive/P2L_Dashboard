import { redirect } from 'next/navigation';

export default function AssistantPage() {
  redirect('/knowledge?tab=chat&scope=lab');
}
