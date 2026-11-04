using System.Net;
using Xunit;

namespace HiddenTests;

public sealed class Fe8QueryVietnameseNames : IClassFixture<TestHost>
{
    readonly TestHost _host;
    public Fe8QueryVietnameseNames(TestHost host) => _host = host;

    [Fact]
    public async Task Search_binds_vietnamese_query_names()
    {
        var response = await _host.User().GetAsync("/api/v1/items/search?tuKhoa=ham&trang=2");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await Json.ReadAsync(response);
        Assert.Equal("ham", body.Prop("keyword").GetString());
        Assert.Equal(2, body.Prop("page").GetInt32());
        Assert.Equal(1, body.Prop("total").GetInt32());
    }

    [Fact]
    public async Task Search_defaults_page_to_one()
    {
        var response = await _host.User().GetAsync("/api/v1/items/search?tuKhoa=e");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await Json.ReadAsync(response);
        Assert.Equal(1, body.Prop("page").GetInt32());
        Assert.Equal(2, body.Prop("total").GetInt32());
    }

    [Fact]
    public async Task Swagger_documents_vietnamese_query_names()
    {
        var response = await _host.Anonymous().GetAsync("/swagger/v1/swagger.json");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var doc = await Json.ReadAsync(response);
        var parameters = doc.GetProperty("paths")
            .GetProperty("/api/v1/items/search").GetProperty("get")
            .GetProperty("parameters").EnumerateArray().ToArray();
        Assert.Contains(parameters, parameter =>
            parameter.GetProperty("name").GetString() == "tuKhoa" &&
            parameter.GetProperty("in").GetString() == "query");
        Assert.Contains(parameters, parameter =>
            parameter.GetProperty("name").GetString() == "trang" &&
            parameter.GetProperty("in").GetString() == "query");
    }

    [Fact]
    public async Task Search_requires_authentication()
    {
        var response = await _host.Anonymous().GetAsync("/api/v1/items/search?tuKhoa=ham");
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }
}
