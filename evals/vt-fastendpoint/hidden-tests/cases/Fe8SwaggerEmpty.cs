using System.Net;
using System.Text.Json;
using Xunit;

namespace HiddenTests;

public sealed class Fe8SwaggerEmpty : IClassFixture<TestHost>
{
    readonly TestHost _host;
    public Fe8SwaggerEmpty(TestHost host) => _host = host;

    [Fact]
    public async Task Swagger_lists_versioned_endpoints()
    {
        var response = await _host.Anonymous().GetAsync("/swagger/v1/swagger.json");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        var paths = doc.RootElement.GetProperty("paths").EnumerateObject().Select(p => p.Name).ToList();
        Assert.Contains("/api/v1/items", paths);
    }

    [Fact]
    public async Task Routes_are_unchanged()
    {
        var response = await _host.User().GetAsync("/api/v1/items");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var unauthorized = await _host.Anonymous().GetAsync("/api/v1/items");
        Assert.Equal(HttpStatusCode.Unauthorized, unauthorized.StatusCode);
    }
}
