package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
@RequestMapping(method = RequestMethod.GET)
public @interface Hdr {
  @AliasFor(annotation = RequestMapping.class, attribute = "path")
  String[] value() default {};
  @AliasFor(annotation = RequestMapping.class, attribute = "produces")
  String[] produces() default {"application/json"};
}
