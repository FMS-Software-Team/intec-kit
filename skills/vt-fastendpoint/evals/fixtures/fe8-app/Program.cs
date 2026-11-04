using FastEndpoints;
using FastEndpoints.Swagger;
using Inventory.Api.Auth;
using Inventory.Api.Data;
using Microsoft.AspNetCore.Authentication;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddAuthentication(HeaderAuthHandler.SchemeName)
    .AddScheme<AuthenticationSchemeOptions, HeaderAuthHandler>(HeaderAuthHandler.SchemeName, null);
builder.Services.AddAuthorization();

builder.Services.AddSingleton<ItemDatabase>();
builder.Services.AddScoped<IItemRepository, ItemRepository>();

builder.Services.AddFastEndpoints();
builder.Services.SwaggerDocument(o =>
{
    o.DocumentSettings = s =>
    {
        s.Title = "Inventory API";
        s.Version = "v1";
    };
});

var app = builder.Build();

app.UseAuthentication();
app.UseAuthorization();
app.UseFastEndpoints(c =>
{
    c.Endpoints.RoutePrefix = "api";
    c.Versioning.Prefix = "v";
    c.Versioning.PrependToRoute = true;
    c.Versioning.DefaultVersion = 1;
});
app.UseSwaggerGen();

app.Run();

public partial class Program;
