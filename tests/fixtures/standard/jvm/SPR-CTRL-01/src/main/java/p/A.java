package p;
import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.*;

@Controller
@RequestMapping("/c")
public class A {
  @RequestMapping("/x") @ResponseBody public String x() { return ""; }
}
