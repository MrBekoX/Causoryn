using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace Calc.Tests;

public class IntegrationTestMethodAttribute : TestMethodAttribute { }
public class IntegrationClassAttribute : TestClassAttribute { }

[TestClass]
public class CustomMethodTests
{
    [IntegrationTestMethod] public void Custom() { }
}

[IntegrationClass]
public class CustomClassTests
{
    [TestMethod] public void InCustomClass() { }
}
