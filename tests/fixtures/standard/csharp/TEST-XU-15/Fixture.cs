using Xunit;
namespace Calc.Tests;

public class DbFixture : IDisposable { public void Dispose() { } }

public class FixtureTests : IClassFixture<DbFixture>
{
    private readonly DbFixture _db;
    public FixtureTests(DbFixture db) { _db = db; }
    [Fact] public void UsesFixture() { Assert.NotNull(_db); }
}
