# Inventory API conventions

- One folder per feature slice: `Features/<Area>/<UseCase>/Endpoint.cs` (request, response,
  validator and endpoint may live in the same file).
- Request/response property names are English PascalCase; DTO members that must be present
  are declared with the C# `required` modifier.
- Endpoints require an authenticated user unless the task says otherwise.
- Data access goes through the scoped `IItemRepository` (it behaves like a DbContext).
