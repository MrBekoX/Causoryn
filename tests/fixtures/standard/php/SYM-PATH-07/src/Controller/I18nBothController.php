<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route(['en' => '/en', 'fr' => '/fr'])]
final class I18nBothController extends AbstractController
{
    #[Route(['en' => '/about', 'fr' => '/a-propos'])]
    public function a(): Response
    {
        return new Response('a');
    }
}
