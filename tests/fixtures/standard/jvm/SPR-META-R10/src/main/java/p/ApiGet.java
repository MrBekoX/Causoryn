package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
@RequestMapping(method = RequestMethod.GET)
public @interface ApiGet {
  @AliasFor(annotation = RequestMapping.class, attribute = "path")
  String[] value() default {"/dflt"};

  @AliasFor(annotation = RequestMapping.class, attribute = "path")
  String[] path() default {"/dflt"};

  @AliasFor(annotation = RequestMapping.class, attribute = "value")
  String[] mapping() default {"/dflt"};
}
