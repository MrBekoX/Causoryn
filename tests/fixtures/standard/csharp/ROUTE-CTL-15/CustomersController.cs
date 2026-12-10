using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

public class CustomersController : ApiBase
{
    [HttpGet] public IActionResult List() => Ok();
    [HttpGet("{id}")] public IActionResult Get(int id) => Ok();
}
