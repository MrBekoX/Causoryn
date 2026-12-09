using NUnit.Framework;
namespace Shop.Tests;

public class OrderTests
{
    public class Create { [Test] public void Works() { } }
    public class Delete { [Test] public void Works() { } }
}

public class CustomerTests
{
    public class Create { [Test] public void Works() { } [Test] public void Fails() { } }
}
