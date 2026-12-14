---
id: MAN-GEN-001
title: Getting Started and Platform Overview
category: getting-started
summary: "An introduction to Manageasy, its user roles, features, workflows and platform rules."
version: 1.0
status: draft
visibility: public
audiences:
  - landlord
  - property_manager
  - tenant
  - platform_admin
---

# Getting Started and Platform Overview

## 1. Introduction

Manageasy is a property-management platform designed to help property owners,
property managers and tenants manage property-related activities through
a centralized system.

Manageasy provides centralized access to property management information.

The platform brings together property records, units, tenant relationships,
leases, rent charges, payments, maintenance and communication.

This document introduces the platform, explains its main concepts and
describes the responsibilities of each user role.

**Document status:** Draft. This document must be reviewed and approved
before publication.

## 2. Understanding User Roles

Manageasy supports four principal user roles.

### 2.1 Landlord

A landlord is the owner of one or more properties registered on the platform.

A landlord can, subject to the platform's authorization rules:

- Create and manage properties.
- Register and manage units belonging to their properties.
- Invite tenants to join their properties.
- Invite property managers to manage assigned properties.
- Manage leases and property-related financial information.
- Monitor maintenance activities.
- Review property-related reports and activity.

A landlord remains responsible for the properties they own.

### 2.2 Property Manager

A property manager is a user assigned by a landlord to manage particular
properties.

A property manager:

- Does not become the owner of an assigned property.
- Cannot independently create properties.
- Can access properties assigned to them while the assignment is active.
- Can perform permitted management activities within their assigned
  properties.
- Loses access to a property when the assignment is revoked.

Access to a property is determined by the manager's active assignment.

### 2.3 Tenant

A tenant is a user associated with a property through a tenant-property
relationship.

A tenant account is separate from the tenant's association with a particular
property. Having an account does not automatically mean that the tenant is
associated with every property.

A tenant may use the platform to access permitted information about their
tenancy, including leases, rent charges, payments and maintenance activities.

### 2.4 Platform Administrator

A platform administrator has full platform-wide privileges across Manageasy, including access to all users, properties, units, tenants, managers, leases, payments, maintenance, support, documentation and administrative functions. All operations remain subject to security safeguards, business integrity rules and audit logging.

## 3. Understanding the Main Platform Concepts

### 3.1 Properties

A property represents a building, development or other rental property
managed through Manageasy.

A property belongs to a landlord. Property managers receive access through
assignments made by landlords.

A property may have an active or archived lifecycle state.

Archiving is subject to business restrictions. A property cannot be archived
while it has active tenants or leases.

### 3.2 Units

A unit represents an individual rentable space within a property.

Examples include apartments, rooms and commercial spaces.

Manageasy supports the following unit statuses:

- Active
- Maintenance
- Inactive
- Archived

A unit with an active lease cannot be archived.

### 3.3 Tenants

Tenants have user accounts and property-specific associations.

The tenant-property relationship records which property a tenant belongs to
and the state of that association.

Tenant associations may be:

- Pending
- Active
- Inactive

An invitation is not the same as a completed tenant association.

### 3.4 Managers

Landlords can invite managers to work with their properties.

Manager invitations have an expiry period. Once a manager accepts an
invitation, the platform records the manager's assignment.

A landlord can revoke an assignment. A revoked manager must no longer have
access through that assignment.

### 3.5 Leases

A lease records the rental agreement between a tenant and a landlord for
a particular unit.

Manageasy supports these lease statuses:

- Scheduled
- Active
- Ended
- Cancelled

A scheduled lease is not necessarily an active tenancy. The lease lifecycle
and its dates determine when it becomes active or ends.

The platform enforces restrictions to prevent conflicting active or
scheduled leases for the same unit.

### 3.6 Rent Charges and Payments

A rent charge represents an amount due for a rental period.

A payment represents money received and recorded against a tenant's
financial obligations.

A rent charge and a payment are different records. A payment does not
automatically mean that every outstanding charge has been settled.

Financial balances and payment allocations must be determined using
Manageasy's recorded financial transactions.

### 3.7 Maintenance

The maintenance module supports the reporting and management of
property-related maintenance issues.

Maintenance activities may involve requests, assignments, updates,
attachments and expenses, depending on the user's permissions.

### 3.8 Support

Manageasy provides a support-ticket workflow for users who need assistance.

Users can submit tickets, view their own tickets and exchange messages.
Platform administrators can access and manage the support queue.

A support ticket is not a substitute for a property maintenance request.

## 4. Getting Started

### 4.1 Accessing Manageasy

Open the official Manageasy application address provided by your
organization.

**Application address:** To be verified before publication.

### 4.2 Signing In

1. Open the Manageasy application.
2. Navigate to the login page.
3. Enter your registered email address.
4. Enter your password.
5. Submit the login form.

Your access depends on your account status and assigned role.

### 4.3 Account Invitations

Some users join Manageasy through invitations.

An invitation must be accepted through the appropriate invitation process.
Receiving an invitation alone does not establish an active property
relationship or manager assignment.

Invitation links may expire.

### 4.4 Understanding Your Dashboard

The dashboard and navigation options depend on your role.

Users should only expect to see functions permitted by their assigned
permissions.

The exact dashboard widgets, labels and navigation paths must be verified
against the current frontend before this guide is published.

## 5. Important Business Rules

The following rules govern important platform activities:

1. Landlords own their properties.
2. Property managers receive access through landlord assignments.
3. Property managers cannot create properties.
4. A manager's access depends on an active assignment.
5. Tenant accounts are separate from property-specific tenant associations.
6. Invitations must be accepted to complete the relevant association.
7. Units with active leases cannot be archived.
8. Properties with active tenants or leases cannot be archived.
9. Lease statuses and dates determine the lease lifecycle.
10. Rent charges and payments are separate financial records.
11. Financial operations must follow the platform's backend validation rules.

Users should not assume that an action is permitted merely because a button
or screen is visible. The backend enforces the platform's business rules.

## 6. Account Security

Users should:

- Keep their passwords private.
- Sign out when using a shared computer.
- Avoid sharing invitation links.
- Use only their own account.
- Report suspicious account activity.
- Contact platform support when they cannot access their account.

Manageasy uses authenticated sessions and checks account activity when
protected backend resources are accessed.

## 7. Troubleshooting

### I cannot sign in

Check that your email address and password are correct. If the problem
continues, use the available password-recovery process or contact support.

### I cannot access a property

Your role may not permit access, or your manager or tenant association may
not be active. Contact the landlord or platform administrator as appropriate.

### I cannot archive a unit

Check whether the unit has an active lease. The platform prevents archiving
a unit while an active lease exists.

### I cannot archive a property

Check whether the property still has active tenants or leases.

### My invitation does not work

The invitation may have expired, already been used or become invalid.
Request assistance from the person who issued it.

### I need technical assistance

Submit a support ticket through the application's support functionality.

## 8. Glossary

| Term | Meaning |
|---|---|
| Landlord | Owner of a property |
| Property manager | User assigned to manage a property |
| Tenant | User associated with a rental property |
| Property | Rental building or development |
| Unit | Individual rentable space |
| Lease | Rental agreement for a unit |
| Rent charge | Amount due for a rental period |
| Payment | Recorded money received |
| Invitation | Request for a user to join a property or management relationship |
| Assignment | Permission granted to a manager for a property |
| Archive | Lifecycle action that removes a record from active use |

## 9. Related Documentation

Additional guides should cover:

- Account registration and authentication
- Property management
- Unit management
- Tenant invitations and associations
- Manager invitations and assignments
- Lease management
- Rent charges and payments
- Maintenance management
- Notifications
- Support tickets
- Account security

## 10. Document Maintenance

This document is maintained as part of the Manageasy knowledge base.

Changes must be reviewed before publication.

Only authorized platform administrators may publish documentation.

Published versions should be retained in the documentation history so that
changes can be reviewed and traced.
