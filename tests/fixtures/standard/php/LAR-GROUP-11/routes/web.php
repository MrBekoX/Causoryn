<?php

use Illuminate\Support\Facades\Route;

Route::namespace('App\\Http\\Controllers\\Admin')->group(function () {
    Route::get('/dash', 'DashboardController@index');
});
Route::group(['namespace' => 'App\\Http\\Controllers', 'prefix' => 'p'], function () {
    Route::get('/users', 'UserController@index');
});
