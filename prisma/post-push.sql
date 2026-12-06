CREATE UNIQUE INDEX IF NOT EXISTS one_success_per_applicant
ON "PaymentTransaction"("applicantId")
WHERE status = 'SUCCESS';