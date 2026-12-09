using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[Route("api/orders")]
public class Orders : ControllerBase
{
    [HttpGet] public IActionResult List() => Ok();
}
