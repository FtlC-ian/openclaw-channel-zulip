# Approval replay follow-ups

Structural constraints: ingress rows remain owned until completion; failures release
without advancing the acknowledged prefix. Approval replay must pass current sender
authorization and must never fall through to agent dispatch. Observer readiness is
separate from Gateway connection success. Changes preserve atomic reaction admission
and the existing checkpoint prefix protocol.

#152: no configured approvers means restoration has nothing to load. Such controls
complete as logged no-ops through the existing authorization path, rather than being
retained for a future configuration change. Held controls expire after 24 hours
(the approval-binding lifetime), measured from durable receipt, and complete with a
warning; this bounds dead rows without adding a new persistent counter or schema.
