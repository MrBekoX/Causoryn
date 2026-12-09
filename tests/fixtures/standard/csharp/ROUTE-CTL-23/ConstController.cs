using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route(Routes.Orders)]
public class ConstController : ControllerBase
{
    [HttpGet(Routes.ById)] public IActionResult Get(int id) => Ok();
    [HttpGet($"{Routes.Version}/list")] public IActionResult List() => Ok();
}
