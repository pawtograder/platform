import { getBranding } from "@/lib/branding";
import SignOutClient from "./SignOutClient";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  return {
    title: `Sign out · ${getBranding().name}`
  };
}

type SearchParams = { error?: string };

export default async function SignOut(props: { searchParams: Promise<SearchParams> }) {
  const { error } = await props.searchParams;
  return <SignOutClient error={error} />;
}
