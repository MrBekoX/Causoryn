using Xunit;
namespace Calc.Tests;

public class BaseTests
{
    [Fact] public void Shared() { }
}

public class DerivedTests : BaseTests
{
    [Fact] public void Extra() { }
}
