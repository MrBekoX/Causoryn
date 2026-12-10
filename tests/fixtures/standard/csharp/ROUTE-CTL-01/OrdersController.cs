using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class OrdersController : ControllerBase
{
    [HttpGet] public IActionResult List() => Ok();
    [HttpGet("{id}")] public IActionResult Get(int id) => Ok();
    [HttpPost] public IActionResult Create() => Ok();
    [HttpPut("{id}")] public IActionResult Update(int id) => Ok();
    [HttpDelete("{id}")] public IActionResult Delete(int id) => Ok();
}
