using Xunit;
namespace Calc.Tests;

public class IntegrationFactAttribute : FactAttribute { }

public class CustomTests
{
    [IntegrationFact] public void Custom() { }
    [Fact] public void Plain() { }
    [Trait("Category", "slow")] [Fact] public void WithTrait() { }
}
