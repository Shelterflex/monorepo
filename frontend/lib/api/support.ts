import { apiPost } from '@/lib/apiClient'

export interface SupportMessageRequest {
  name: string
  email: string
  phone?: string
  subject: string
  message: string
}

export interface SupportMessageResponse {
  success: true
  messageId: string
}

/**
 * Submits a contact-form message through the shared API client (#2300).
 *
 * On a 400 the thrown `ApiError` carries `details` as a `{ field: message }`
 * map, which the contact form shows next to each field.
 *
 * @throws ApiError when the request fails
 */
export async function submitSupportMessage(
  data: SupportMessageRequest,
): Promise<SupportMessageResponse> {
  const body: SupportMessageRequest = {
    ...data,
    // An empty optional phone is sent as absent, not as an empty string.
    ...(data.phone?.trim() ? { phone: data.phone.trim() } : { phone: undefined }),
  }
  return apiPost<SupportMessageResponse>('/api/support/messages', body)
}
