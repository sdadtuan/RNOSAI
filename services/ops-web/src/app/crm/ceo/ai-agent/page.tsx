import { redirect } from 'next/navigation';

/**
 * The separate "Màn duyệt CEO" for AI packages was removed: deals handed to AI ("Giao AI") go through the normal
 * CRM screens (Sales approves the Solution, the CEO approves the quote on the lead page, GDKD approves the contract).
 * Old links land on the AI Agent settings.
 */
export default function AiAgentCeoScreenRemoved() {
  redirect('/crm/ceo/ai-agent/settings');
}
