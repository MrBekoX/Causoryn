using NUnit.Framework;
namespace Calc.Tests;

public class IntegrationTestAttribute : TestAttribute { }

public class CustomTests
{
    [IntegrationTest] public void Custom() { }
    [Test, Category("slow")] public void Plain() { }
}
