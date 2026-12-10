using Xunit;
namespace Calc.Tests;

public abstract class ContractTests<T> where T : new()
{
    [Fact] public void Creates() { var x = new T(); }
}

public class StringBuilderContract : ContractTests<System.Text.StringBuilder> { }
public class ListContract : ContractTests<List<int>> { }
