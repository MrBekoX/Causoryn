using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public abstract class CrudControllerBase : ControllerBase
{
    [HttpGet] public virtual IActionResult List() => Ok();
    [HttpGet("{id}")] public virtual IActionResult Get(int id) => Ok();
}
