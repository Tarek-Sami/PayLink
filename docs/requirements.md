# 1. Problem Summary

PayLink is a backend system that allows customers to pay utility bills using a digital wallet.

The system supports bill payments for services such as electricity, water, and mobile services. Customers can view their wallet balance, check bill amounts, review applicable fees, and pay bills securely.

PayLink manages the complete payment process, including holding funds before contacting the biller, handling successful and failed payments, managing timeouts, and recording all money movements.

The system also supports biller integrations, agent-assisted payments, notifications, and transaction auditing. Its main goal is to provide a reliable and secure bill payment service while preventing duplicate charges and incorrect wallet balances.

# 2. Stakeholders

| Stakeholder | Description |
|---|---|
| Customer | A user who pays utility bills using a digital wallet. |
| Agent | A person who makes payments on behalf of customers and earns commission. |
| Admin | A person responsible for managing billers, services, fees, and limits. |
| Support Employee | A person who searches payment records and handles customer payment issues. |
| Biller Companies | External companies such as ElectroCo, AquaCo, and TopUpNet that receive bill payments. |
| PayLink System | The backend system responsible for managing wallets, payments, and transactions. |
| External Service Providers | External services used for operations such as top-ups and sending notifications. |

# 3. Functional Requirements – User Stories

This section describes the functional requirements of the PayLink system as user stories with acceptance criteria.

The original requirement IDs and priorities are preserved from the project brief.

## 3.1 Account and Wallet Management

### US-01: Register a Customer Account

**Original Requirement:** FR-1  
**Priority:** Must

**User Story:**

As a customer, I want to register a PayLink account, so that I can access the system's services.

**Acceptance Criteria:**

- **Given:** A new customer provides the required registration information.
- **When:** The customer submits the registration request.
- **Then:** The system creates a customer account with a basic verification level.

### US-02: Upgrade Customer Verification Level

**Original Requirement:** FR-2  
**Priority:** Should

**User Story:**

As a customer, I want to upgrade my account to a verified level, so that I can benefit from higher payment limits.

**Acceptance Criteria:**

- **Given:** A customer has a basic verification level.
- **When:** The customer's verification is successfully approved.
- **Then:** The system upgrades the account to verified and applies the higher payment limits.

### US-03: View Wallet Balance and Transaction History

**Original Requirement:** FR-3  
**Priority:** Must

**User Story:**

As a customer, I want to view my available balance, held balance, and transaction history, so that I can track my money.

**Acceptance Criteria:**

- **Given:** The customer has a registered wallet.
- **When:** The customer requests wallet information.
- **Then:** The system displays the available balance, held balance, and transaction history.

### US-04: Top Up Wallet

**Original Requirement:** FR-4  
**Priority:** Must

**User Story:**

As a customer, I want to add money to my wallet using a simulated card payment or agent cash, so that I can pay my bills.

**Acceptance Criteria:**

- **Given:** The customer has a valid wallet.
- **When:** The customer completes a simulated card top-up or an agent records a cash top-up.
- **Then:** The system records the top-up and updates the wallet balance.

### US-05: Record Wallet Balance Changes

**Original Requirement:** FR-5  
**Priority:** Must

**User Story:**

As a system administrator, I want every wallet balance change to be recorded in a ledger, so that all money movements can be tracked accurately.

**Acceptance Criteria:**

- **Given:** A wallet balance changes because of a top-up, payment, hold, or refund.
- **When:** The money movement is processed.
- **Then:** The system creates a ledger entry for that movement.
- **And:** Wallet balances are calculated from ledger entries rather than being overwritten directly.

## 3.2 Biller Catalog Management

### US-06: Manage Billers and Services

**Original Requirement:** FR-6  
**Priority:** Must

**User Story:**

As an admin, I want to add, edit, and disable billers and their services, so that I can manage the available payment providers.

**Acceptance Criteria:**

- **Given:** The admin is authorized to manage the biller catalog.
- **When:** The admin adds, edits, or disables a biller or service.
- **Then:** The system saves the changes and updates the biller catalog.

### US-07: View Available Billers and Required Input Fields

**Original Requirement:** FR-7  
**Priority:** Must

**User Story:**

As a customer, I want to view available billers and their required input fields, so that I know what information I need before making a payment.

**Acceptance Criteria:**

- **Given:** The biller catalog contains active billers and services.
- **When:** The customer requests the available billers.
- **Then:** The system displays the active billers, their services, and the required input fields for each service.

## 3.3 Payment Processing

### US-08: Perform a Bill Inquiry

**Original Requirement:** FR-8  
**Priority:** Must

**User Story:**

As a customer, I want to check my bill amount and applicable fees before paying, so that I know the total amount I will be charged.

**Acceptance Criteria:**

- **Given:** The customer selects a biller and provides the required information.
- **When:** The customer requests a bill inquiry.
- **Then:** The system retrieves the bill amount and calculates the applicable service fee.
- **And:** The system displays the bill amount, fee, and total before payment.

### US-09: Pay a Bill Using the Wallet

**Original Requirement:** FR-9  
**Priority:** Must

**User Story:**

As a customer, I want to pay a bill using my wallet, so that I can complete bill payments without paying manually to the biller.

**Acceptance Criteria:**

- **Given:** The customer has a valid bill inquiry and sufficient available wallet balance.
- **When:** The customer confirms the payment.
- **Then:** The system starts the payment process and sends the payment request to the selected biller.

### US-10: Prevent Duplicate Payment Requests

**Original Requirement:** FR-10  
**Priority:** Must

**User Story:**

As a customer, I want repeated payment requests with the same idempotency key to return the original result, so that I am not charged twice.

**Acceptance Criteria:**

- **Given:** A payment request has already been processed using a specific idempotency key.
- **When:** The same request is submitted again with the same key.
- **Then:** The system returns the original payment result.
- **And:** The system does not create another payment or charge the customer again.

### US-11: Enforce the Payment Life Cycle

**Original Requirement:** FR-11  
**Priority:** Must

**User Story:**

As a system administrator, I want every payment to follow the defined payment life cycle, so that payment states remain valid and consistent.

**Acceptance Criteria:**

- **Given:** A payment is created in the system.
- **When:** The payment moves from one state to another.
- **Then:** The system allows only the state transitions defined in the project brief.
- **And:** Any invalid state transition is rejected.

### US-12: Hold Funds Before Contacting the Biller

**Original Requirement:** FR-12  
**Priority:** Must

**User Story:**

As a customer, I want the payment amount to be held before the biller is contacted, so that my money is protected during payment processing.

**Acceptance Criteria:**

- **Given:** The customer confirms a valid payment.
- **When:** The payment process starts.
- **Then:** The system moves the required amount from the available balance to the held balance before calling the biller.
- **And:** If the payment fails, the system releases the held funds back to the available balance.

### US-13: Handle Biller Timeouts

**Original Requirement:** FR-13  
**Priority:** Must

**User Story:**

As a customer, I want the system to handle biller timeouts and retry payment status checks, so that I can know the result of a delayed payment.

**Acceptance Criteria:**

- **Given:** A biller does not respond within the allowed timeout.
- **When:** The timeout is reached.
- **Then:** The payment status becomes Unknown.
- **And:** The system keeps the funds held and re-queries the biller according to the defined retry rules.
- **And:** The system performs up to three status re-queries after 1, 5, and 15 minutes.

### US-14: Handle Asynchronous Biller Callbacks

**Original Requirement:** FR-14  
**Priority:** Must

**User Story:**

As a system administrator, I want the system to accept asynchronous callbacks from TopUpNet and ignore duplicate callbacks, so that payment results are processed correctly.

**Acceptance Criteria:**

- **Given:** TopUpNet sends a payment status callback.
- **When:** The system receives the callback.
- **Then:** The system processes the callback and updates the payment status according to its result.
- **And:** If the same callback is received again, the duplicate is ignored and does not process the payment twice.

### US-15: Support Multiple Billers

**Original Requirement:** FR-15  
**Priority:** Must

**User Story:**

As a customer, I want to pay bills through different biller companies, so that I can use PayLink for multiple services.

**Acceptance Criteria:**

- **Given:** PayLink has configured biller integrations.
- **When:** A customer selects a biller and makes a payment request.
- **Then:** The system communicates with the selected biller using its supported integration format.
- **And:** The system supports at least ElectroCo, AquaCo, and TopUpNet.
- **And:** NetCo batch integration is optional.

### US-16: Calculate Service Fees

**Original Requirement:** FR-16  
**Priority:** Must

**User Story:**

As a customer, I want service fees to be calculated according to the defined fee rules, so that I pay the correct total amount.

**Acceptance Criteria:**

- **Given:** A customer requests a bill inquiry or payment.
- **When:** The system calculates the service fee.
- **Then:** It applies the correct fixed, percentage, or tiered fee according to the biller and service type.
- **And:** If an eligible promotion is active, the system applies the promotional fee.
- **And:** The system displays the correct total amount before payment.

## 3.4 Agents and Payment Limits

### US-17: Agent-Assisted Payments and Commission

**Original Requirement:** FR-17  
**Priority:** Should

**User Story:**

As an agent, I want to make payments on behalf of customers and earn a commission, so that I can provide payment services and receive earnings.

**Acceptance Criteria:**

- **Given:** An authorized agent performs a payment on behalf of a customer.
- **When:** The payment is successfully completed.
- **Then:** The system records the agent's involvement in the payment.
- **And:** The system credits the agent's wallet with 40% of the service fee.
- **And:** No commission is credited for an unsuccessful payment.

### US-18: Enforce Single and Daily Payment Limits

**Original Requirement:** FR-18  
**Priority:** Must

**User Story:**

As a customer, I want the system to check single-payment and daily payment limits, so that I know whether my payment is allowed.

**Acceptance Criteria:**

- **Given:** A customer submits a payment request.
- **When:** The requested amount exceeds the single-payment limit or the remaining daily limit.
- **Then:** The system rejects the payment.
- **And:** The system provides a clear rejection reason.

### US-19: Detect Excessive Payment Activity

**Original Requirement:** FR-19  
**Priority:** Should

**User Story:**

As a system administrator, I want the system to detect excessive payment activity, so that suspicious payment behavior can be restricted.

**Acceptance Criteria:**

- **Given:** An account performs more than five payment attempts within 60 seconds.
- **When:** The system detects this activity.
- **Then:** The system blocks the account for 10 minutes.

## 3.5 Support and Account Management

### US-20: Search Payment History

**Original Requirement:** FR-20  
**Priority:** Must

**User Story:**

As a support employee, I want to search for a payment using its reference number, so that I can investigate customer payment issues.

**Acceptance Criteria:**

- **Given:** A support employee has a valid payment reference.
- **When:** The employee searches for the payment.
- **Then:** The system displays the payment details and its full history.

### US-21: Block and Unblock Customer Accounts

**Original Requirement:** FR-21  
**Priority:** Should

**User Story:**

As a support employee, I want to block and unblock customer accounts, so that I can help manage accounts with security or payment issues.

**Acceptance Criteria:**

- **Given:** A support employee is authorized to manage customer accounts.
- **When:** The employee blocks or unblocks an account.
- **Then:** The system updates the account status accordingly.

## 3.6 Notifications

### US-22: Notify Customers About Payment Results

**Original Requirement:** FR-22  
**Priority:** Must

**User Story:**

As a customer, I want to receive SMS and push notifications when a payment succeeds or fails, so that I know the result of my transaction.

**Acceptance Criteria:**

- **Given:** A payment reaches Completed or Failed status.
- **When:** The payment status is updated.
- **Then:** The system sends an SMS and a push notification to the customer containing the payment result.

### US-23: Retry Failed Notifications

**Original Requirement:** FR-23  
**Priority:** Should

**User Story:**

As a customer, I want failed notifications to be retried, so that I have another chance to receive important payment updates.

**Acceptance Criteria:**

- **Given:** An SMS or email notification fails to be delivered.
- **When:** The notification retry process starts.
- **Then:** The system retries sending the notification up to three times.
- **And:** If all attempts fail, the notification is marked as undelivered.

## 3.7 Administration and Auditing

### US-24: Update Fees and Payment Limits

**Original Requirement:** FR-24  
**Priority:** Should

**User Story:**

As an admin, I want to edit fee and payment limit values without redeploying the application, so that I can update business rules easily.

**Acceptance Criteria:**

- **Given:** An admin is authorized to manage fee and limit settings.
- **When:** The admin updates a fee or payment limit.
- **Then:** The system saves the new configuration.
- **And:** The updated values are applied without redeploying the application.

### US-25: Maintain an Audit Log

**Original Requirement:** FR-25  
**Priority:** Must

**User Story:**

As a system administrator, I want all money movements and admin actions to be recorded in an audit log, so that important system activities can be traced and reviewed.

**Acceptance Criteria:**

- **Given:** A money movement or admin action occurs.
- **When:** The action is completed.
- **Then:** The system records the action in the audit log.
- **And:** The record contains sufficient information to identify and review the action.

## 3.8 Reconciliation and Additional Features

### US-26: Generate a Daily Reconciliation Report

**Original Requirement:** FR-26  
**Priority:** Should

**User Story:**

As a support employee, I want to generate a daily reconciliation report from the biller's settlement file, so that I can identify differences between PayLink records and biller records.

**Acceptance Criteria:**

- **Given:** A biller provides its daily settlement file.
- **When:** The reconciliation process runs.
- **Then:** The system compares the settlement file with PayLink's payment records.
- **And:** Any differences are flagged in the reconciliation report for review.

### US-27: Request a Refund for a Completed Payment

**Original Requirement:** FR-27  
**Priority:** Could

**User Story:**

As a customer, I want to request a refund for a completed payment, so that I can ask for my money back when a valid reason exists.

**Acceptance Criteria:**

- **Given:** The customer has a completed payment.
- **When:** The customer submits a refund request.
- **Then:** The system records the refund request and sends it for support approval.
- **And:** The refund is processed only after support approves the request.

### US-28: View Daily System Statistics

**Original Requirement:** FR-28  
**Priority:** Could

**User Story:**

As an admin, I want to view daily payment statistics, so that I can monitor PayLink's business performance.

**Acceptance Criteria:**

- **Given:** The system has recorded payment activity for a specific day.
- **When:** The admin requests the daily statistics.
- **Then:** The system displays the total number of payments, fees earned, commissions paid, and failures per biller.

# 4. Non-Functional Requirements

| ID | Quality | Requirement / Target | How to Measure |
|---|---|---|---|
| NFR-01 | Correctness | The system must prevent double charges and negative wallet balances. | Zero double charges and zero negative balances in concurrency and duplicate request tests. |
| NFR-02 | Performance | The system must sustain 100 payments per second for 1 minute against mock billers. | Run a performance test and verify that the target is achieved. |
| NFR-03 | Resilience | An outage in one biller must not stop payments to other billers. | Simulate one biller outage and verify that other billers continue processing payments. |
| NFR-04 | Modifiability | Adding a new biller must only require changes to the Biller Integration module and configuration. | Add a new mock biller and verify that existing modules remain unchanged. |
| NFR-05 | Auditability | 100% of money movements must have an audit record containing who, when, and why. | Check audit records for all money movements and verify that none are missing. |
| NFR-06 | Testability | Domain logic must achieve at least 70% line coverage. | Measure line coverage in the CI pipeline. |
| NFR-07 | Security | All protected API endpoints must require authentication, and users must only access operations allowed by their roles. | 100% of protected endpoints must pass authorization tests, including tests for unauthorized and forbidden access. |

# AI Discussions and Design Decisions

### 1. Why Java?

Java is preferred for backend development because it supports OOP, makes Design Patterns easier to apply, and provides strong code organization and maintainability. With Spring Boot, it helps build scalable, secure, and reliable applications.

**For PayLink:** Java Spring Boot is suitable for building a modular backend with reusable and maintainable code.

### 2. AI Suggested to add Reliability as a Non-Functional Requirement 

We did not add Reliability as a separate requirement because most of its aspects are already covered by Correctness and Resilience. Therefore, adding it would create overlap rather than introduce a new quality requirement.

### 3. Why Was Security Added?

We added Security because PayLink handles sensitive customer accounts, wallet balances, and financial transactions. It ensures that users can only access authorized operations and protects the system from unauthorized access.

### 4. Biller Integration

**Question:** Should each biller have its own integration logic inside the Payment Processing module?

**Decision:** No. Use the Adapter Pattern and separate biller integrations to avoid coupling payment processing to specific billers.

### 5. Payment and Notifications

**Question:** Should payment processing wait until SMS and push notifications are successfully delivered?

**Decision:** No. Payment completion must remain independent of notification delivery, and failed notifications should be retried separately.

### 6. Configurable Fees and Limits

**Question:** Should fees and payment limits be hardcoded in the application?

**Decision:** No. Store them in configurable settings so administrators can update them without redeployment.
