"""Compatibility imports for integrations written before the provider interface."""

from .providers.supermemory import NAMESPACE_MAX, NAMESPACE_RE, REFERENCE_DATE_HEADER, Supermemory, namespace_name

__all__ = ["NAMESPACE_MAX", "NAMESPACE_RE", "REFERENCE_DATE_HEADER", "Supermemory", "namespace_name"]
