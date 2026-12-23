import test from 'node:test';
import assert from 'node:assert/strict';
import * as alerts from '@edgewarn/web-utils/alerts';

const alert = (event, description = '', headline = '') => ({ type: 'Feature', geometry: null, properties: { event, description, headline } });
const { hazardLine, hazardParts, heroTitleForAlert, isFlashFloodEmergency, warningCopy } = alerts;

test('hazardLine reads the tags, then the HAZARD text', () => {
    assert.equal(hazardLine(alert('Severe Thunderstorm Warning', 'MAX HAIL SIZE...1.75 IN\nMAX WIND GUST...70 MPH')), 'Up to 70 mph winds and 1.75 inch hail.', 'the documented example');
    assert.equal(hazardLine(alert('Severe Thunderstorm Warning', 'MAX WIND GUST...<50 MPH')), 'Up to 50 mph winds.');
    assert.equal(hazardLine(alert('Severe Thunderstorm Warning', 'MAX HAIL SIZE...1.00 IN')), 'Up to 1.00 inch hail.');
    assert.equal(hazardLine(alert('Tornado Warning', 'HAZARD...Damaging tornado.\n\nSOURCE...Radar indicated rotation.')), 'Damaging tornado. Radar-indicated rotation.');
    assert.equal(hazardLine(alert('Severe Thunderstorm Warning')), null);
    assert.equal(hazardLine(alert('Flood Warning', 'MAX WIND GUST...70 MPH')), null, 'not a storm product');
});

test('hazardParts lists hazards and how the tornado is known', () => {
    assert.deepEqual(hazardParts(alert('Severe Thunderstorm Warning', 'MAX WIND GUST...60 MPH\nMAX HAIL SIZE...1.00 IN')), ['60 MPH winds', '1.00 IN hail']);
    assert.deepEqual(hazardParts(alert('Tornado Warning', 'HAZARD...Tornado.\nSOURCE...Weather spotters confirmed tornado.')), ['Tornado.', 'confirmed tornado']);
    assert.deepEqual(hazardParts(alert('Tornado Warning', 'SOURCE...Radar indicated rotation.')), ['radar-indicated rotation']);
    assert.deepEqual(hazardParts(alert('Tornado Warning')), []);
});

test('only emergencies get a band and a lead', () => {
    const emergencies = [
        alert('Tornado Warning', 'TORNADO EMERGENCY for Moore.'),
        alert('Tornado Warning', 'This is a PARTICULARLY DANGEROUS SITUATION.'),
        alert('Tornado Warning', 'SOURCE...Emergency management confirmed tornado.'),
        alert('Flash Flood Warning', 'This is a FLASH FLOOD EMERGENCY for Tulsa.'),
    ];
    for (const a of emergencies) {
        const copy = warningCopy(a);
        assert.ok(copy.band && copy.lead && copy.command, a.properties.description);
    }
    assert.equal(warningCopy(emergencies[0]).title, 'Tornado emergency');
    assert.equal(warningCopy(emergencies[3]).title, 'Flash flood emergency');
    for (const event of ['Tornado Warning', 'Flash Flood Warning', 'Severe Thunderstorm Warning', 'Tornado Watch', 'Severe Thunderstorm Watch', 'Flash Flood Watch', 'Flood Watch', 'Special Weather Statement', 'Dust Storm Warning']) {
        const copy = warningCopy(alert(event));
        assert.deepEqual([copy.band, copy.lead], [null, null], event);
        assert.ok(copy.command.length > 0, event);
    }
});

test('the command suits the hazard: down for a tornado, up for a flood, and no shelter order for a watch', () => {
    const command = (event) => warningCopy(alert(event)).command;
    assert.match(command('Tornado Warning'), /basement|lowest floor/);
    assert.match(command('tornado warning '), /basement|lowest floor/, 'case and padding aside');
    assert.match(command('Flash Flood Warning'), /higher ground/);
    assert.doesNotMatch(command('Flash Flood Warning'), /basement/);
    assert.match(command('Severe Thunderstorm Warning'), /indoors/);
    for (const watch of ['Tornado Watch', 'Severe Thunderstorm Watch', 'Flood Watch']) assert.match(command(watch), /possible/, watch);
    assert.equal(command('Flood Watch'), command('Flash Flood Watch'));
    assert.equal(warningCopy(alert('')).title, 'Weather alert');
});

test('the hero title follows the same severity order', () => {
    const title = (event, text) => heroTitleForAlert(alert(event, text));
    assert.match(title('Tornado Warning', 'TORNADO EMERGENCY. PARTICULARLY DANGEROUS SITUATION.'), /^Tornado emergency/);
    assert.match(title('Tornado Warning', 'SOURCE...Law enforcement confirmed tornado.'), /^Confirmed tornado/);
    assert.match(title('Tornado Warning', 'SOURCE...Radar indicated rotation.'), /^Tornado warning/);
    assert.match(title('Flash Flood Warning', 'FLASH FLOOD EMERGENCY'), /^Flash flood emergency/);
    assert.match(title('Flash Flood Warning'), /^Flash flood warning/);
    assert.match(title('Special Weather Statement'), /^Thunderstorm activity/);
    assert.equal(isFlashFloodEmergency(alert('Flash Flood Warning', '', 'FLASH FLOOD EMERGENCY for Tulsa')), true, 'the headline counts');
    assert.equal(isFlashFloodEmergency(alert('Flash Flood Warning')), false);
});
