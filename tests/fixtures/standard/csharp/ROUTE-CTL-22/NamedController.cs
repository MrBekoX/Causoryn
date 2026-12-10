using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class NamedController : ControllerBase
{
    [HttpGet("{id}", Name = "GetNamed")] public IActionResult Get(int id) => Ok();
    [HttpGet(Name = "ListNamed", Order = 2)] public IActionResult List() => Ok();
    [HttpPost(template: "create")] public IActionResult Create() => Ok();
}
